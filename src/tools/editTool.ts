import type { Map as MapLibreMap } from 'maplibre-gl';
import { ACTIVE_FILL_LAYER_ID, ACTIVE_LINE_LAYER_ID, ALL_FEATURE_HIT_LAYERS } from '../map/featureLayerIds';
import {
  ADJACENCY_TOLERANCE_DEG,
  fixAdjacencyGeometries,
  computeBounds,
  geometriesIntersect,
  getGeometryKind,
  isDegenerateOpenRing,
  normalizeGeometry,
  simplifyGeometry,
  simplifyGeometries,
  unionPolygonGeometries,
} from '../services/geometryOps';
import { DEFAULT_POLYGON_STYLE } from '../services/geojson';
import type { EditorFeature, EditorGeometry } from '../store/mapStore';
import { ObjectContextMenu, type ObjectMenuItem } from '../ui/objectMenu';
import { getBrushState, setBrushEnabled, subscribeBrush, type BrushState } from '../ui/brushBar';
import type { OverlayFeature, Tool, ToolContext } from './types';
import {
  SNAP_RADIUS_PX,
  allocateFeatureId,
  brushCircleFeature,
  brushCircleIntersectsGeometry,
  distancePx,
  eventLngLat,
  findFeatureAtWithPriority,
  findFeaturesAtPriority,
  nextCyclicFeature,
  previewLineFeature,
  projectPoint,
  projectionCameraKey,
  screenPointOf,
  setMapCursor,
  type LngLatTuple,
  type ScreenPoint,
} from './toolUtils';
import {
  findNearestVertex,
  prepareFeatureBoundsIndex,
  queryFeaturesByBounds,
} from './spatialIndex';

const VERTEX_HIT_PX = 14;
const PHANTOM_HIT_PX = 10;
const FEATURE_HIT_PX = 8;
const GRID_CELL_PX = 15;
const CLICK_DRAG_THRESHOLD_PX = 4;
const DUPLICATE_OFFSET_PX = 10;
const BRUSH_CIRCLE_STEPS = 48;
/** At or below this many open points the edit overlay renders every handle and phantom. */
const EDIT_OVERLAY_ALL_THRESHOLD = 2000;
/** Hard cap on rendered vertex handles in the large-feature LOD overlay. */
const MAX_RENDERED_VERTICES = 1500;
/** Combined cap for rendered vertices + phantom midpoint handles. */
const MAX_OVERLAY_FEATURES = 3000;
/** Viewport expansion per side (20%) used to keep handles near the edges visible. */
const VIEWPORT_EXPAND_MARGIN = 0.2;
/** Zoom is quantized to 0.5 levels for the LOD rebuild key. */
const LOD_ZOOM_BUCKET = 0.5;
/** Minimum interval between post-paint brush selection evaluations during a drag. */
const BRUSH_SELECTION_THROTTLE_MS = 60;
const EMPTY_OVERLAY_FEATURES: OverlayFeature[] = [];

interface VertexRef {
  partIndex: number;
  ringIndex: number;
  pointIndex: number;
}

interface PhantomRef {
  partIndex: number;
  ringIndex: number;
  segmentIndex: number;
}

interface WorkPart {
  /** Polygon: exterior + holes, closed later on output. Line: a single open array. */
  rings: LngLatTuple[][];
}

interface WorkGeometry {
  kind: 'polygon' | 'line';
  multi: boolean;
  parts: WorkPart[];
}

interface GridEntry {
  screen: ScreenPoint;
  order: number;
}

class ScreenGrid<T extends GridEntry> {
  private readonly cells = new Map<string, T[]>();

  constructor(private readonly cellSize: number) {}

  insert(entry: T): void {
    const cx = Math.floor(entry.screen.x / this.cellSize);
    const cy = Math.floor(entry.screen.y / this.cellSize);
    const key = `${cx}:${cy}`;
    const bucket = this.cells.get(key);
    if (bucket) bucket.push(entry);
    else this.cells.set(key, [entry]);
  }

  query(point: ScreenPoint, maxDistance: number): T | null {
    const cx = Math.floor(point.x / this.cellSize);
    const cy = Math.floor(point.y / this.cellSize);
    const reach = Math.max(1, Math.ceil(maxDistance / this.cellSize));
    let best: T | null = null;
    let bestDistance = maxDistance + 1e-9;
    for (let dx = -reach; dx <= reach; dx += 1) {
      for (let dy = -reach; dy <= reach; dy += 1) {
        const bucket = this.cells.get(`${cx + dx}:${cy + dy}`);
        if (!bucket) continue;
        for (const entry of bucket) {
          const distance = Math.hypot(point.x - entry.screen.x, point.y - entry.screen.y);
          if (distance > maxDistance) continue;
          if (
            distance < bestDistance - 1e-9 ||
            (Math.abs(distance - bestDistance) <= 1e-9 && (best === null || entry.order < best.order))
          ) {
            best = entry;
            bestDistance = distance;
          }
        }
      }
    }
    return best;
  }
}

interface VertexEntry extends GridEntry {
  ref: VertexRef;
  lngLat: LngLatTuple;
}

interface PhantomEntry extends GridEntry {
  ref: PhantomRef;
  lngLat: LngLatTuple;
}

interface ActiveGrid {
  key: string;
  vertices: ScreenGrid<VertexEntry>;
  phantoms: ScreenGrid<PhantomEntry>;
}

type HoverState =
  | { kind: 'vertex'; ref: VertexRef }
  | { kind: 'phantom'; ref: PhantomRef }
  | null;

interface EmptyDrag {
  mode: 'empty';
  rafId: null;
  startScreen: ScreenPoint;
  moved: boolean;
}

interface WholeDrag {
  mode: 'whole';
  rafId: number | null;
  targetId: string;
  originalWork: WorkGeometry;
  originalFeature: EditorFeature;
  startLngLat: LngLatTuple;
  startScreen: ScreenPoint;
  latestScreen: ScreenPoint;
  latestLngLat: LngLatTuple;
  moved: boolean;
}

interface VertexDrag {
  mode: 'vertex';
  rafId: number | null;
  targetId: string;
  ref: VertexRef;
  originalWork: WorkGeometry;
  originalFeature: EditorFeature;
  /** True when the gesture inserted a phantom vertex (must commit even without movement). */
  baseChanged: boolean;
  startScreen: ScreenPoint;
  moved: boolean;
  latestScreen: ScreenPoint;
  latestLngLat: LngLatTuple;
  snapActive: boolean;
  highlightLngLat: LngLatTuple;
  draggedHandle: OverlayFeature | null;
  highlight: OverlayFeature | null;
  /** True when the drag started in large-feature LOD mode (no live active-feature uploads). */
  large: boolean;
  /** Local cursor-overlay preview segments for large-mode vertex drags. */
  cursorPreview: OverlayFeature[] | null;
}

type DragState = EmptyDrag | WholeDrag | VertexDrag;

interface BrushDrag {
  rafId: number | null;
  startScreen: ScreenPoint;
  latestScreen: ScreenPoint;
  latestLngLat: LngLatTuple;
  moved: boolean;
  add: boolean;
}

interface PointerSnapshot {
  screen: ScreenPoint;
  lngLat: LngLatTuple;
}

interface LodViewport {
  key: string;
  west: number;
  south: number;
  east: number;
  north: number;
  /** Antimeridian/unknown bounds fallback: collect all vertices (still capped via stride). */
  all: boolean;
}

/* -------------------------------------------------------------------------- */
/* Geometry work-model helpers                                                */
/* -------------------------------------------------------------------------- */

function clampLng(value: number): number {
  return Math.min(180, Math.max(-180, value));
}

function clampLat(value: number): number {
  return Math.min(90, Math.max(-90, value));
}

function sameLngLat(a: LngLatTuple | null | undefined, b: LngLatTuple | null | undefined): boolean {
  if (!a || !b) return a === b;
  return a[0] === b[0] && a[1] === b[1];
}

function sameVertexRef(a: VertexRef, b: VertexRef): boolean {
  return a.partIndex === b.partIndex && a.ringIndex === b.ringIndex && a.pointIndex === b.pointIndex;
}

function samePhantomRef(a: PhantomRef, b: PhantomRef): boolean {
  return a.partIndex === b.partIndex && a.ringIndex === b.ringIndex && a.segmentIndex === b.segmentIndex;
}

function sameHover(a: HoverState, b: HoverState): boolean {
  if (a === null || b === null) return a === b;
  if (a.kind === 'vertex' && b.kind === 'vertex') return sameVertexRef(a.ref, b.ref);
  if (a.kind === 'phantom' && b.kind === 'phantom') return samePhantomRef(a.ref, b.ref);
  return false;
}

function isSelectionToggleModifier(event: { originalEvent: MouseEvent }): boolean {
  return event.originalEvent.ctrlKey || event.originalEvent.metaKey;
}

function isAltModifier(event: { originalEvent: MouseEvent }): boolean {
  return event.originalEvent.altKey;
}

function openRingFromPositions(coords: readonly (readonly number[])[]): LngLatTuple[] {
  const points: LngLatTuple[] = [];
  for (const coordinate of coords) {
    const lng = coordinate[0];
    const lat = coordinate[1];
    if (typeof lng === 'number' && typeof lat === 'number') points.push([lng, lat]);
  }
  if (points.length > 1) {
    const first = points[0];
    const last = points[points.length - 1];
    if (first && last && first[0] === last[0] && first[1] === last[1]) points.pop();
  }
  return points;
}

function lineFromPositions(coords: readonly (readonly number[])[]): LngLatTuple[] {
  const points: LngLatTuple[] = [];
  for (const coordinate of coords) {
    const lng = coordinate[0];
    const lat = coordinate[1];
    if (typeof lng === 'number' && typeof lat === 'number') points.push([lng, lat]);
  }
  return points;
}

function toWorkGeometry(geometry: EditorGeometry): WorkGeometry {
  switch (geometry.type) {
    case 'Polygon':
      return {
        kind: 'polygon',
        multi: false,
        parts: [{ rings: geometry.coordinates.map(openRingFromPositions) }],
      };
    case 'MultiPolygon':
      return {
        kind: 'polygon',
        multi: true,
        parts: geometry.coordinates.map((rings) => ({ rings: rings.map(openRingFromPositions) })),
      };
    case 'LineString':
      return {
        kind: 'line',
        multi: false,
        parts: [{ rings: [lineFromPositions(geometry.coordinates)] }],
      };
    case 'MultiLineString':
      return {
        kind: 'line',
        multi: true,
        parts: geometry.coordinates.map((line) => ({ rings: [lineFromPositions(line)] })),
      };
  }
}

function printPositions(points: readonly LngLatTuple[]): [number, number][] {
  const output: [number, number][] = [];
  for (const point of points) output.push([point[0], point[1]]);
  return output;
}

function toGeometry(work: WorkGeometry): EditorGeometry {
  if (work.kind === 'polygon') {
    const polygonRings = (part: WorkPart): [number, number][][] =>
      part.rings.map((ring) => {
        const closed = printPositions(ring);
        const first = closed[0];
        if (first) closed.push([first[0], first[1]]);
        return closed;
      });
    if (work.multi) {
      return { type: 'MultiPolygon', coordinates: work.parts.map(polygonRings) };
    }
    const only = work.parts[0];
    return { type: 'Polygon', coordinates: only ? polygonRings(only) : [] };
  }

  const linePositions = (part: WorkPart): [number, number][] => printPositions(part.rings[0] ?? []);
  if (work.multi) {
    return { type: 'MultiLineString', coordinates: work.parts.map(linePositions) };
  }
  const only = work.parts[0];
  return { type: 'LineString', coordinates: only ? linePositions(only) : [] };
}

function cloneWork(work: WorkGeometry): WorkGeometry {
  return {
    kind: work.kind,
    multi: work.multi,
    parts: work.parts.map((part) => ({
      rings: part.rings.map((ring) => ring.map((point): LngLatTuple => [point[0], point[1]])),
    })),
  };
}

function forEachVertex(work: WorkGeometry, callback: (ref: VertexRef, lngLat: LngLatTuple) => void): void {
  for (let p = 0; p < work.parts.length; p += 1) {
    const part = work.parts[p];
    if (!part) continue;
    for (let r = 0; r < part.rings.length; r += 1) {
      const ring = part.rings[r];
      if (!ring) continue;
      for (let i = 0; i < ring.length; i += 1) {
        const point = ring[i];
        if (point) callback({ partIndex: p, ringIndex: r, pointIndex: i }, point);
      }
    }
  }
}

function forEachPhantom(work: WorkGeometry, callback: (ref: PhantomRef, lngLat: LngLatTuple) => void): void {
  for (let p = 0; p < work.parts.length; p += 1) {
    const part = work.parts[p];
    if (!part) continue;
    for (let r = 0; r < part.rings.length; r += 1) {
      const ring = part.rings[r];
      if (!ring) continue;
      const count = ring.length;
      if (count < 2) continue;
      const segmentCount = work.kind === 'polygon' ? count : count - 1;
      for (let i = 0; i < segmentCount; i += 1) {
        const a = ring[i];
        const b = ring[(i + 1) % count];
        if (!a || !b) continue;
        callback({ partIndex: p, ringIndex: r, segmentIndex: i }, [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2]);
      }
    }
  }
}

function getPoint(work: WorkGeometry, ref: VertexRef): LngLatTuple | null {
  return work.parts[ref.partIndex]?.rings[ref.ringIndex]?.[ref.pointIndex] ?? null;
}

function setPoint(work: WorkGeometry, ref: VertexRef, lngLat: LngLatTuple): void {
  const ring = work.parts[ref.partIndex]?.rings[ref.ringIndex];
  if (!ring) return;
  ring[ref.pointIndex] = [lngLat[0], lngLat[1]];
}

function translateWork(source: WorkGeometry, deltaLng: number, deltaLat: number): WorkGeometry {
  const translated = cloneWork(source);
  for (const part of translated.parts) {
    for (const ring of part.rings) {
      for (let i = 0; i < ring.length; i += 1) {
        const point = ring[i];
        if (!point) continue;
        ring[i] = [clampLng(point[0] + deltaLng), clampLat(point[1] + deltaLat)];
      }
    }
  }
  return translated;
}

/* -------------------------------------------------------------------------- */
/* Overlay feature builders                                                   */
/* -------------------------------------------------------------------------- */

function makeVertexFeature(lngLat: LngLatTuple, ref: VertexRef, hovered: boolean): OverlayFeature {
  return {
    type: 'Feature',
    geometry: { type: 'Point', coordinates: [lngLat[0], lngLat[1]] },
    properties: hovered
      ? {
          kind: 'vertex',
          radius: 11,
          color: '#2563eb',
          strokeColor: '#ffffff',
          strokeWidth: 2.5,
          partIndex: ref.partIndex,
          ringIndex: ref.ringIndex,
          pointIndex: ref.pointIndex,
        }
      : {
          kind: 'vertex',
          radius: 6,
          color: '#ffffff',
          strokeColor: '#0369a1',
          strokeWidth: 2,
          partIndex: ref.partIndex,
          ringIndex: ref.ringIndex,
          pointIndex: ref.pointIndex,
        },
  };
}

function makePhantomFeature(lngLat: LngLatTuple, ref: PhantomRef, hovered: boolean): OverlayFeature {
  return {
    type: 'Feature',
    geometry: { type: 'Point', coordinates: [lngLat[0], lngLat[1]] },
    properties: hovered
      ? {
          kind: 'phantom',
          radius: 7,
          color: '#2563eb',
          partIndex: ref.partIndex,
          ringIndex: ref.ringIndex,
          segmentIndex: ref.segmentIndex,
        }
      : {
          kind: 'phantom',
          radius: 4,
          color: '#64748b',
          partIndex: ref.partIndex,
          ringIndex: ref.ringIndex,
          segmentIndex: ref.segmentIndex,
        },
  };
}

function makeHighlightFeature(lngLat: LngLatTuple, color: string, radius: number): OverlayFeature {
  return {
    type: 'Feature',
    geometry: { type: 'Point', coordinates: [lngLat[0], lngLat[1]] },
    properties: { kind: 'highlight', color, radius },
  };
}

function phantomKey(ref: PhantomRef): string {
  return `${ref.partIndex}:${ref.ringIndex}:${ref.segmentIndex}`;
}

function setFeaturePoint(feature: OverlayFeature, lngLat: LngLatTuple): void {
  if (feature.geometry.type === 'Point') {
    feature.geometry.coordinates = [lngLat[0], lngLat[1]];
  } else {
    feature.geometry = { type: 'Point', coordinates: [lngLat[0], lngLat[1]] };
  }
}

function vertexKey(ref: VertexRef): string {
  return `${ref.partIndex}:${ref.ringIndex}:${ref.pointIndex}`;
}

function phantomPoint(work: WorkGeometry, ref: PhantomRef): LngLatTuple | null {
  const ring = work.parts[ref.partIndex]?.rings[ref.ringIndex];
  if (!ring || ring.length < 2) return null;
  const count = ring.length;
  if (work.kind === 'polygon') {
    if (ref.segmentIndex < 0 || ref.segmentIndex >= count) return null;
  } else if (ref.segmentIndex < 0 || ref.segmentIndex >= count - 1) {
    return null;
  }
  const a = ring[ref.segmentIndex];
  const b = ring[work.kind === 'polygon' ? (ref.segmentIndex + 1) % count : ref.segmentIndex + 1];
  if (!a || !b) return null;
  return [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
}

function countWorkOpenPoints(work: WorkGeometry | null): number {
  if (!work) return 0;
  let count = 0;
  for (const part of work.parts) {
    for (const ring of part.rings) count += ring.length;
  }
  return count;
}

/**
 * Stable LOD key from quantized viewport (expanded by 20% per side, clamped) and
 * zoom bucket. Antimeridian/unknown bounds fall back to "all vertices" mode.
 */
function computeLodViewport(map: MapLibreMap): LodViewport {
  const zoomBucket = Math.round(map.getZoom() / LOD_ZOOM_BUCKET) * LOD_ZOOM_BUCKET;
  const zoomKey = zoomBucket.toFixed(1);
  const all: LodViewport = {
    key: `all|${zoomKey}`,
    west: -180,
    south: -90,
    east: 180,
    north: 90,
    all: true,
  };
  try {
    const bounds = map.getBounds();
    const rawWest = bounds.getWest();
    const rawEast = bounds.getEast();
    const rawSouth = bounds.getSouth();
    const rawNorth = bounds.getNorth();
    const spanLng = rawEast - rawWest;
    const spanLat = rawNorth - rawSouth;
    if (
      !Number.isFinite(rawWest) ||
      !Number.isFinite(rawEast) ||
      !Number.isFinite(rawSouth) ||
      !Number.isFinite(rawNorth) ||
      spanLng <= 0 ||
      spanLat <= 0 ||
      rawWest < -180 ||
      rawEast > 180 ||
      rawWest > rawEast
    ) {
      return all;
    }
    const west = clampLng(rawWest - spanLng * VIEWPORT_EXPAND_MARGIN);
    const east = clampLng(rawEast + spanLng * VIEWPORT_EXPAND_MARGIN);
    const south = clampLat(rawSouth - spanLat * VIEWPORT_EXPAND_MARGIN);
    const north = clampLat(rawNorth + spanLat * VIEWPORT_EXPAND_MARGIN);
    return {
      key: `${zoomKey}|${west.toFixed(4)}|${south.toFixed(4)}|${east.toFixed(4)}|${north.toFixed(4)}`,
      west,
      south,
      east,
      north,
      all: false,
    };
  } catch {
    return all;
  }
}

/* -------------------------------------------------------------------------- */
/* Tool                                                                       */
/* -------------------------------------------------------------------------- */

export function createEditTool(): Tool {
  let activeContext: ToolContext | null = null;
  let unsubscribeStore: (() => void) | null = null;
  let selectedId: string | null = null;
  let currentFeature: EditorFeature | null = null;
  let work: WorkGeometry | null = null;
  let workPointCount = 0;
  let largeFeatureMode = false;
  let hover: HoverState = null;
  let activeGrid: ActiveGrid | null = null;
  let overlayFeatures: OverlayFeature[] = EMPTY_OVERLAY_FEATURES;
  const phantomFeatures = new Map<string, OverlayFeature>();
  const phantomFeatureIndex = new Map<string, number>();
  const renderedVertexKeys = new Set<string>();
  let renderedVertexRefs: Array<{ ref: VertexRef; key: string }> = [];
  let renderedPhantomRefs: Array<{ ref: PhantomRef; key: string }> = [];
  const renderedVertexFeatureIndex = new Map<string, number>();
  let overlayRenderedLarge = false;
  let overlayLodKey = '';
  let hoveredVertexKey: string | null = null;
  let hoveredPhantomKey: string | null = null;
  let hoverHighlightFeature: OverlayFeature | null = null;
  let editOverlayEmitted: OverlayFeature[] | null = null;
  let editOverlaySourceBase: OverlayFeature[] | null = null;
  let editOverlaySourceBrush: OverlayFeature | null | undefined = undefined;
  let editOverlaySourceMulti = false;
  let editOverlaySourceBrushEnabled = false;
  let brushHoverRafId: number | null = null;
  let brushHoverScreen: ScreenPoint | null = null;
  let lastBrushCircleScreen: ScreenPoint | null = null;
  let hoverRafId: number | null = null;
  let hoverLatestScreen: ScreenPoint | null = null;
  let lodCameraRafId: number | null = null;
  let cameraListenersAttached = false;
  let drag: DragState | null = null;
  let modifierPress = false;
  let dragPanDisabledByTool = false;
  let restoreDoubleClickZoom = false;
  let windowDragListenersAttached = false;
  let menu: ObjectContextMenu | null = null;
  let brushState: Readonly<BrushState> = getBrushState();
  let unsubscribeBrush: (() => void) | null = null;
  let brushOverlay: OverlayFeature | null = null;
  let multiSelected = false;
  let brushDrag: BrushDrag | null = null;
  let multiActionBusy = false;
  let brushSelectionTimer: ReturnType<typeof setTimeout> | null = null;
  let brushSelectionToken = 0;
  let lastBrushSelectionRun = 0;
  let pendingBrushSelection: {
    context: ToolContext;
    state: BrushDrag;
    screen: ScreenPoint;
    add: boolean;
    token: number;
  } | null = null;
  let boundsPrewarmTimer: ReturnType<typeof setTimeout> | null = null;
  let prewarmedFeatures: readonly EditorFeature[] | null = null;
  let boundsPrewarmTarget: readonly EditorFeature[] | null = null;

  const getMenu = (): ObjectContextMenu => {
    if (!menu) menu = new ObjectContextMenu();
    return menu;
  };

  const closeMenu = (): void => {
    menu?.close();
  };

  const resetRenderedState = (): void => {
    hoveredVertexKey = null;
    hoveredPhantomKey = null;
    hoverHighlightFeature = null;
    overlayRenderedLarge = false;
    overlayLodKey = '';
    renderedVertexKeys.clear();
    renderedVertexRefs = [];
    renderedPhantomRefs = [];
    renderedVertexFeatureIndex.clear();
    phantomFeatureIndex.clear();
    phantomFeatures.clear();
  };

  const refreshWorkMetrics = (): void => {
    workPointCount = countWorkOpenPoints(work);
    largeFeatureMode = workPointCount > EDIT_OVERLAY_ALL_THRESHOLD;
  };

  const setWorkGeometry = (next: WorkGeometry | null): void => {
    work = next;
    refreshWorkMetrics();
  };

  const cameraKey = (map: MapLibreMap): string => {
    const center = map.getCenter();
    const canvas = map.getCanvas();
    return `${center.lng}|${center.lat}|${map.getZoom()}|${map.getBearing()}|${map.getPitch()}|${canvas.clientWidth}x${canvas.clientHeight}`;
  };

  const gridKey = (context: ToolContext): string =>
    largeFeatureMode ? `lod|${overlayLodKey}|${cameraKey(context.map)}` : cameraKey(context.map);

  const cancelBoundsPrewarm = (): void => {
    if (boundsPrewarmTimer !== null) {
      clearTimeout(boundsPrewarmTimer);
      boundsPrewarmTimer = null;
    }
    boundsPrewarmTarget = null;
  };

  /** Prewarm the cached feature-bounds index off the first brush drag frame. */
  const scheduleFeatureBoundsPrewarm = (context: ToolContext): void => {
    const features = context.store.getState().features;
    if (features === prewarmedFeatures || features === boundsPrewarmTarget) return;
    boundsPrewarmTarget = features;
    if (boundsPrewarmTimer !== null) clearTimeout(boundsPrewarmTimer);
    boundsPrewarmTimer = setTimeout(() => {
      boundsPrewarmTimer = null;
      const target = boundsPrewarmTarget;
      boundsPrewarmTarget = null;
      if (!target) return;
      const current = activeContext;
      if (!current || current !== context) return;
      const latest = current.store.getState().features;
      prepareFeatureBoundsIndex(latest);
      prewarmedFeatures = latest;
      if (latest !== target) scheduleFeatureBoundsPrewarm(current);
    }, 0);
  };

  const createDraftFeature = (): EditorFeature | null => {
    if (!currentFeature || !work) return null;
    return { ...currentFeature, geometry: toGeometry(work) };
  };

  const rebuildActiveGrid = (context: ToolContext): ActiveGrid | null => {
    if (!work) {
      activeGrid = null;
      return null;
    }
    const vertices = new ScreenGrid<VertexEntry>(GRID_CELL_PX);
    const phantoms = new ScreenGrid<PhantomEntry>(GRID_CELL_PX);
    let order = 0;
    if (largeFeatureMode) {
      // Large mode only pick among the rendered LOD subset.
      for (const entry of renderedVertexRefs) {
        const point = getPoint(work, entry.ref);
        if (!point) continue;
        const lngLat: LngLatTuple = [point[0], point[1]];
        vertices.insert({
          ref: entry.ref,
          lngLat,
          screen: projectPoint(context.map, lngLat),
          order: order++,
        });
      }
      for (const entry of renderedPhantomRefs) {
        const lngLat = phantomPoint(work, entry.ref);
        if (!lngLat) continue;
        phantoms.insert({
          ref: entry.ref,
          lngLat,
          screen: projectPoint(context.map, lngLat),
          order: order++,
        });
      }
    } else {
      forEachVertex(work, (ref, lngLat) => {
        const screen = projectPoint(context.map, lngLat);
        vertices.insert({ ref, lngLat, screen, order: order++ });
      });
      forEachPhantom(work, (ref, lngLat) => {
        const screen = projectPoint(context.map, lngLat);
        phantoms.insert({ ref, lngLat, screen, order: order++ });
      });
    }
    activeGrid = { key: gridKey(context), vertices, phantoms };
    return activeGrid;
  };

  const ensureActiveGrid = (context: ToolContext): ActiveGrid | null => {
    if (!work) {
      activeGrid = null;
      return null;
    }
    if (largeFeatureMode) {
      const viewport = computeLodViewport(context.map);
      const cameraInMotion =
        context.map.isMoving() || context.map.isZooming() || context.map.isRotating();
      // Never rebuild the LOD subset during continuous pan/zoom frames; moveend/zoomend
      // schedules a single coalesced rebuild instead.
      if (!overlayRenderedLarge || (viewport.key !== overlayLodKey && !cameraInMotion)) {
        rebuildOverlay(context);
      }
    }
    const key = gridKey(context);
    if (!activeGrid || activeGrid.key !== key) return rebuildActiveGrid(context);
    return activeGrid;
  };

  const invalidateEditOverlay = (): void => {
    editOverlayEmitted = null;
  };

  /** Combine single-selection handles (suppressed while multi-selected) with the brush circle. */
  const syncEditOverlay = (context: ToolContext): void => {
    const brushEnabled = brushState.enabled;
    if (
      editOverlayEmitted !== null &&
      editOverlaySourceBase === overlayFeatures &&
      editOverlaySourceBrush === brushOverlay &&
      editOverlaySourceMulti === multiSelected &&
      editOverlaySourceBrushEnabled === brushEnabled
    ) {
      // Same cached array reference: MapView skips the duplicate source upload.
      context.overlay.setEditOverlay(editOverlayEmitted);
      return;
    }
    const features: OverlayFeature[] = [];
    if (!multiSelected) features.push(...overlayFeatures);
    if (brushEnabled && brushOverlay) features.push(brushOverlay);
    editOverlayEmitted = features;
    editOverlaySourceBase = overlayFeatures;
    editOverlaySourceBrush = brushOverlay;
    editOverlaySourceMulti = multiSelected;
    editOverlaySourceBrushEnabled = brushEnabled;
    context.overlay.setEditOverlay(features);
  };

  function rebuildOverlay(context: ToolContext): void {
    resetRenderedState();
    if (multiSelected || !work || !selectedId) {
      overlayFeatures = EMPTY_OVERLAY_FEATURES;
      if (drag && drag.mode === 'vertex') {
        drag.draggedHandle = null;
        drag.highlight = null;
      }
      invalidateEditOverlay();
      syncEditOverlay(context);
      return;
    }

    const features: OverlayFeature[] = [];
    const dragVertex = drag && drag.mode === 'vertex' ? drag : null;
    if (dragVertex) {
      dragVertex.draggedHandle = null;
      dragVertex.highlight = null;
    }
    const currentHover = hover;
    const hoverVisual: { lngLat: LngLatTuple | null; color: string; radius: number } = {
      lngLat: null,
      color: '#f59e0b',
      radius: 13,
    };

    const addVertex = (ref: VertexRef, lngLat: LngLatTuple): void => {
      const key = vertexKey(ref);
      const isHover =
        currentHover !== null && currentHover.kind === 'vertex' && sameVertexRef(currentHover.ref, ref);
      const feature = makeVertexFeature(lngLat, ref, isHover);
      const index = features.length;
      features.push(feature);
      renderedVertexKeys.add(key);
      renderedVertexFeatureIndex.set(key, index);
      renderedVertexRefs.push({ ref, key });
      if (dragVertex && sameVertexRef(dragVertex.ref, ref)) dragVertex.draggedHandle = feature;
      if (isHover) {
        hoveredVertexKey = key;
        hoverVisual.lngLat = lngLat;
        hoverVisual.color = '#f59e0b';
        hoverVisual.radius = 13;
      }
    };

    // Always leave one slot for the trailing highlight ring so overlay count stays <= cap.
    const canAddPhantom = (): boolean => features.length < MAX_OVERLAY_FEATURES - 1;

    const addPhantom = (ref: PhantomRef, lngLat: LngLatTuple): void => {
      if (!canAddPhantom()) return;
      const key = phantomKey(ref);
      const isHover =
        currentHover !== null &&
        currentHover.kind === 'phantom' &&
        samePhantomRef(currentHover.ref, ref);
      const feature = makePhantomFeature(lngLat, ref, isHover);
      const index = features.length;
      features.push(feature);
      phantomFeatures.set(key, feature);
      phantomFeatureIndex.set(key, index);
      renderedPhantomRefs.push({ ref, key });
      if (isHover) {
        hoveredPhantomKey = key;
        hoverVisual.lngLat = lngLat;
        hoverVisual.color = '#2563eb';
        hoverVisual.radius = 10;
      }
    };

    if (!largeFeatureMode) {
      forEachVertex(work, (ref, lngLat) => addVertex(ref, lngLat));
      forEachPhantom(work, (ref, lngLat) => addPhantom(ref, lngLat));
    } else {
      const viewport = computeLodViewport(context.map);
      const inViewport = (point: LngLatTuple): boolean =>
        viewport.all ||
        (point[0] >= viewport.west &&
          point[0] <= viewport.east &&
          point[1] >= viewport.south &&
          point[1] <= viewport.north);

      const collected: Array<{ ref: VertexRef; lngLat: LngLatTuple }> = [];
      for (let p = 0; p < work.parts.length; p += 1) {
        const part = work.parts[p];
        if (!part) continue;
        for (let r = 0; r < part.rings.length; r += 1) {
          const ring = part.rings[r];
          if (!ring) continue;
          for (let i = 0; i < ring.length; i += 1) {
            const point = ring[i];
            if (!point || !inViewport(point)) continue;
            collected.push({
              ref: { partIndex: p, ringIndex: r, pointIndex: i },
              lngLat: point,
            });
          }
        }
      }

      if (collected.length <= MAX_RENDERED_VERTICES) {
        for (const item of collected) addVertex(item.ref, item.lngLat);
        // Stride 1: phantoms for edges whose endpoints are both rendered and midpoint in viewport.
        for (let p = 0; p < work.parts.length; p += 1) {
          const part = work.parts[p];
          if (!part) continue;
          for (let r = 0; r < part.rings.length; r += 1) {
            const ring = part.rings[r];
            if (!ring || ring.length < 2) continue;
            const count = ring.length;
            const segmentCount = work.kind === 'polygon' ? count : count - 1;
            for (let i = 0; i < segmentCount; i += 1) {
              const nextIndex = work.kind === 'polygon' ? (i + 1) % count : i + 1;
              const keyA = vertexKey({ partIndex: p, ringIndex: r, pointIndex: i });
              const keyB = vertexKey({ partIndex: p, ringIndex: r, pointIndex: nextIndex });
              if (!renderedVertexKeys.has(keyA) || !renderedVertexKeys.has(keyB)) continue;
              const a = ring[i];
              const b = ring[nextIndex];
              if (!a || !b) continue;
              const midpoint: LngLatTuple = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
              if (!inViewport(midpoint)) continue;
              addPhantom({ partIndex: p, ringIndex: r, segmentIndex: i }, midpoint);
            }
          }
        }
      } else {
        // Strided LOD: deterministic every stride-th collected vertex, no phantoms.
        const stride = Math.ceil(collected.length / MAX_RENDERED_VERTICES);
        for (let i = 0; i < collected.length; i += stride) {
          const item = collected[i];
          if (item) addVertex(item.ref, item.lngLat);
        }
      }
      overlayLodKey = viewport.key;
      overlayRenderedLarge = true;
    }

    if (dragVertex) {
      const highlight = makeHighlightFeature(
        dragVertex.highlightLngLat,
        dragVertex.snapActive ? '#f59e0b' : '#2563eb',
        13,
      );
      features.push(highlight);
      dragVertex.highlight = highlight;
      if (dragVertex.draggedHandle) setFeaturePoint(dragVertex.draggedHandle, dragVertex.highlightLngLat);
    } else if (hoverVisual.lngLat) {
      const highlight = makeHighlightFeature(hoverVisual.lngLat, hoverVisual.color, hoverVisual.radius);
      features.push(highlight);
      hoverHighlightFeature = highlight;
    }

    overlayFeatures = features;
    invalidateEditOverlay();
    syncEditOverlay(context);
  }

  /** Large-mode hover updates only the affected overlay features (no LOD rescan/rebuild). */
  const updateLargeHover = (context: ToolContext): void => {
    if (!work || !overlayRenderedLarge || multiSelected || !selectedId) {
      rebuildOverlay(context);
      return;
    }
    let changed = false;
    if (hoveredVertexKey !== null) {
      const index = renderedVertexFeatureIndex.get(hoveredVertexKey);
      const previous = index !== undefined ? overlayFeatures[index] : undefined;
      if (index !== undefined && previous) {
        const props = previous.properties as Record<string, unknown>;
        const ref: VertexRef = {
          partIndex: Number(props.partIndex),
          ringIndex: Number(props.ringIndex),
          pointIndex: Number(props.pointIndex),
        };
        const lngLat = getPoint(work, ref);
        if (lngLat) {
          overlayFeatures[index] = makeVertexFeature(lngLat, ref, false);
          changed = true;
        }
      }
      hoveredVertexKey = null;
    }
    if (hoveredPhantomKey !== null) {
      const index = phantomFeatureIndex.get(hoveredPhantomKey);
      const previous = index !== undefined ? overlayFeatures[index] : undefined;
      if (index !== undefined && previous) {
        const props = previous.properties as Record<string, unknown>;
        const ref: PhantomRef = {
          partIndex: Number(props.partIndex),
          ringIndex: Number(props.ringIndex),
          segmentIndex: Number(props.segmentIndex),
        };
        const lngLat = phantomPoint(work, ref);
        if (lngLat) {
          const feature = makePhantomFeature(lngLat, ref, false);
          overlayFeatures[index] = feature;
          phantomFeatures.set(hoveredPhantomKey, feature);
          changed = true;
        }
      }
      hoveredPhantomKey = null;
    }
    if (hoverHighlightFeature !== null) {
      const index = overlayFeatures.indexOf(hoverHighlightFeature);
      if (index >= 0) {
        overlayFeatures.splice(index, 1);
        changed = true;
      }
      hoverHighlightFeature = null;
    }
    if (hover && hover.kind === 'vertex') {
      const key = vertexKey(hover.ref);
      const index = renderedVertexFeatureIndex.get(key);
      const lngLat = getPoint(work, hover.ref);
      if (index !== undefined && lngLat) {
        overlayFeatures[index] = makeVertexFeature(lngLat, hover.ref, true);
        hoveredVertexKey = key;
        const highlight = makeHighlightFeature(lngLat, '#f59e0b', 13);
        overlayFeatures.push(highlight);
        hoverHighlightFeature = highlight;
        changed = true;
      }
    } else if (hover && hover.kind === 'phantom') {
      const key = phantomKey(hover.ref);
      const index = phantomFeatureIndex.get(key);
      const lngLat = phantomPoint(work, hover.ref);
      if (index !== undefined && lngLat) {
        const feature = makePhantomFeature(lngLat, hover.ref, true);
        overlayFeatures[index] = feature;
        phantomFeatures.set(key, feature);
        hoveredPhantomKey = key;
        const highlight = makeHighlightFeature(lngLat, '#2563eb', 10);
        overlayFeatures.push(highlight);
        hoverHighlightFeature = highlight;
        changed = true;
      }
    }
    if (changed) {
      invalidateEditOverlay();
      syncEditOverlay(context);
    }
  };

  const adoptSelection = (context: ToolContext, feature: EditorFeature): void => {
    multiSelected = false;
    selectedId = feature.properties.id;
    currentFeature = feature;
    setWorkGeometry(toWorkGeometry(feature.geometry));
    hover = null;
    context.overlay.setActiveFeature(feature);
    activeGrid = null;
    if (!largeFeatureMode) rebuildActiveGrid(context);
    rebuildOverlay(context);
  };

  const selectFeature = (context: ToolContext, feature: EditorFeature): void => {
    adoptSelection(context, feature);
    context.store.setSelectedFeatureId(feature.properties.id);
  };

  const clearLocalState = (context: ToolContext, clearActive: boolean): void => {
    const hadEditState =
      selectedId !== null ||
      currentFeature !== null ||
      work !== null ||
      hover !== null ||
      activeGrid !== null ||
      overlayFeatures.length > 0 ||
      renderedVertexRefs.length > 0 ||
      phantomFeatures.size > 0;
    selectedId = null;
    currentFeature = null;
    setWorkGeometry(null);
    hover = null;
    activeGrid = null;
    if (hadEditState) {
      resetRenderedState();
      overlayFeatures = EMPTY_OVERLAY_FEATURES;
      invalidateEditOverlay();
      syncEditOverlay(context);
    } else {
      overlayFeatures = EMPTY_OVERLAY_FEATURES;
    }
    if (clearActive) context.overlay.setActiveFeature(null);
  };

  const deselect = (context: ToolContext): void => {
    closeMenu();
    multiSelected = false;
    context.overlay.setMultiSelection([]);
    clearLocalState(context, true);
    context.store.setSelectedFeatureId(null);
  };

  const toggleFeatureSelectionByModifier = (context: ToolContext, featureId: string): void => {
    const state = context.store.getState();
    const ids =
      state.selectedFeatureIds.length > 0
        ? state.selectedFeatureIds
        : state.selectedFeatureId
          ? [state.selectedFeatureId]
          : [];
    const next = ids.includes(featureId)
      ? ids.filter((id) => id !== featureId)
      : [...ids, featureId];
    if (next.length === 0) {
      deselect(context);
      return;
    }
    if (next.length === 1) {
      const onlyId = next[0];
      const feature = onlyId
        ? state.features.find((item) => item.properties.id === onlyId)
        : undefined;
      if (!feature) {
        deselect(context);
        return;
      }
      selectFeature(context, feature);
      return;
    }
    context.store.setSelectedFeatureIds(next);
    multiSelected = true;
    selectedId = null;
    currentFeature = null;
    setWorkGeometry(null);
    hover = null;
    activeGrid = null;
    resetRenderedState();
    overlayFeatures = EMPTY_OVERLAY_FEATURES;
    context.overlay.setActiveFeature(null);
    syncSelectionOverlays(context);
  };

  const removeFeatureFromStore = (context: ToolContext, featureId: string): boolean => {
    const state = context.store.getState();
    if (!state.features.some((feature) => feature.properties.id === featureId)) return false;
    const next = state.features.filter((feature) => feature.properties.id !== featureId);
    context.store.setFeatures(next);
    if (selectedId === featureId) {
      closeMenu();
      clearLocalState(context, true);
    }
    return true;
  };

  const deleteCurrentFeature = (context: ToolContext, message?: string): boolean => {
    if (!currentFeature) return false;
    const featureId = currentFeature.properties.id;
    const removed = removeFeatureFromStore(context, featureId);
    if (!removed) return false;
    if (message) context.notify(message, 'success');
    return true;
  };

  const isEmptyCommitGeometry = (geometry: EditorGeometry): boolean => {
    switch (geometry.type) {
      case 'Polygon':
      case 'MultiPolygon':
      case 'LineString':
      case 'MultiLineString':
        return Array.isArray(geometry.coordinates) && geometry.coordinates.length === 0;
    }
  };

  const applyGeometryCommit = (
    context: ToolContext,
    geometry: EditorGeometry,
    messages: { success?: string; error?: string } = {},
    options: { reuseWork?: boolean } = {},
  ): boolean => {
    if (!currentFeature) return false;
    const normalized = normalizeGeometry(geometry);
    if (!normalized) {
      if (isEmptyCommitGeometry(geometry)) {
        return deleteCurrentFeature(context, messages.success);
      }
      setWorkGeometry(toWorkGeometry(currentFeature.geometry));
      context.overlay.setActiveFeature(currentFeature);
      hover = null;
      activeGrid = null;
      if (!largeFeatureMode) rebuildActiveGrid(context);
      rebuildOverlay(context);
      context.notify(messages.error ?? 'Failed to update object geometry.', 'error');
      return false;
    }
    const updated: EditorFeature = { ...currentFeature, geometry: normalized };
    if (!options.reuseWork) {
      setWorkGeometry(toWorkGeometry(normalized));
    } else {
      refreshWorkMetrics();
    }
    currentFeature = updated;
    const features = context.store
      .getState()
      .features.map((feature) => (feature.properties.id === updated.properties.id ? updated : feature));
    // The store subscriber uploads the same `updated` object; setActiveFeature's reference guard
    // makes the explicit call below a no-op, so commit uploads active-feature exactly once.
    context.store.setFeatures(features);
    context.overlay.setActiveFeature(updated);
    hover = null;
    activeGrid = null;
    if (!largeFeatureMode) rebuildActiveGrid(context);
    rebuildOverlay(context);
    if (messages.success) context.notify(messages.success, 'success');
    return true;
  };

  const deleteVertexAt = (context: ToolContext, ref: VertexRef): void => {
    if (!work || !currentFeature) return;
    const part = work.parts[ref.partIndex];
    const ring = part?.rings[ref.ringIndex];
    if (!part || !ring || ref.pointIndex < 0 || ref.pointIndex >= ring.length) return;

    if (work.kind === 'line') {
      ring.splice(ref.pointIndex, 1);
      if (ring.length < 2) part.rings.splice(ref.ringIndex, 1);
      if (part.rings.length === 0) work.parts.splice(ref.partIndex, 1);
    } else {
      ring.splice(ref.pointIndex, 1);
      if (isDegenerateOpenRing(ring)) {
        if (ref.ringIndex === 0) {
          // Degenerate exterior: the whole part collapses (holes cannot outlive it).
          work.parts.splice(ref.partIndex, 1);
        } else {
          // Degenerate hole: drop only the hole and keep the exterior.
          part.rings.splice(ref.ringIndex, 1);
        }
      }
    }
    refreshWorkMetrics();
    applyGeometryCommit(context, toGeometry(work), { success: 'Vertex deleted.' });
  };

  const deleteObject = (context: ToolContext, id: string): void => {
    const state = context.store.getState();
    if (!state.features.some((feature) => feature.properties.id === id)) return;
    if (selectedId === id) {
      closeMenu();
      clearLocalState(context, true);
    }
    const remaining = state.features.filter((feature) => feature.properties.id !== id);
    context.store.setFeatures(remaining);
    context.notify('Object deleted.', 'success');
  };

  const duplicateObject = (context: ToolContext, id: string): void => {
    const state = context.store.getState();
    const source = state.features.find((feature) => feature.properties.id === id);
    if (!source) return;
    const newId = allocateFeatureId(context.store);
    const cloned = toWorkGeometry(source.geometry);
    for (const part of cloned.parts) {
      for (const ring of part.rings) {
        for (let i = 0; i < ring.length; i += 1) {
          const point = ring[i];
          if (!point) continue;
          const projected = context.map.project([point[0], point[1]]);
          const shifted = context.map.unproject([projected.x + DUPLICATE_OFFSET_PX, projected.y + DUPLICATE_OFFSET_PX]);
          ring[i] = [clampLng(shifted.lng), clampLat(shifted.lat)];
        }
      }
    }
    const geometry = normalizeGeometry(toGeometry(cloned));
    if (!geometry) {
      context.notify('Failed to duplicate object.', 'error');
      return;
    }
    const duplicate: EditorFeature = {
      type: 'Feature',
      id: newId,
      geometry,
      properties: { ...source.properties, id: newId },
    };
    context.store.setFeatures([...state.features, duplicate]);
    adoptSelection(context, duplicate);
    context.store.setSelectedFeatureId(newId);
    context.notify('Object duplicated.', 'success');
  };

  const simplifyObject = (context: ToolContext, id: string): void => {
    const state = context.store.getState();
    const feature = state.features.find((item) => item.properties.id === id);
    if (!feature) return;
    const simplified = simplifyGeometry(feature.geometry);
    if (!simplified) {
      context.notify('Failed to simplify object', 'error');
      return;
    }
    const updated: EditorFeature = { ...feature, geometry: simplified };
    const wasSelected = selectedId === id;
    if (wasSelected) {
      currentFeature = updated;
      setWorkGeometry(toWorkGeometry(simplified));
      hover = null;
      activeGrid = null;
    }
    context.store.setFeatures(state.features.map((item) => (item.properties.id === id ? updated : item)));
    if (wasSelected) {
      context.overlay.setActiveFeature(updated);
      if (!largeFeatureMode) rebuildActiveGrid(context);
      rebuildOverlay(context);
    }
    context.notify('Object simplified.', 'success');
  };

  const updateFeatureStyle = (
    context: ToolContext,
    id: string,
    patch: Partial<Pick<EditorFeature['properties'], 'strokeWidth' | 'fillOpacity'>>,
  ): void => {
    const state = context.store.getState();
    const target = state.features.find((feature) => feature.properties.id === id);
    if (!target) return;
    const updated: EditorFeature = {
      ...target,
      properties: { ...target.properties, ...patch },
    };
    context.store.setFeatures(
      state.features.map((feature) => (feature.properties.id === id ? updated : feature)),
    );
  };

  const toggleFeatureStroke = (context: ToolContext, id: string): void => {
    const target = context.store.getState().features.find((feature) => feature.properties.id === id);
    if (!target) return;
    const strokeWidth =
      target.properties.strokeWidth === 0 ? DEFAULT_POLYGON_STYLE.strokeWidth : 0;
    updateFeatureStyle(context, id, { strokeWidth });
  };

  const toggleFeatureFill = (context: ToolContext, id: string): void => {
    const target = context.store.getState().features.find((feature) => feature.properties.id === id);
    if (!target) return;
    const fillOpacity =
      target.properties.fillOpacity === 0 ? DEFAULT_POLYGON_STYLE.fillOpacity : 0;
    updateFeatureStyle(context, id, { fillOpacity });
  };

  const updateSelectedPolygonStyle = (
    context: ToolContext,
    key: 'strokeWidth' | 'fillOpacity',
  ): void => {
    const state = context.store.getState();
    const selectedIds = new Set(state.selectedFeatureIds);
    const targets = state.features.filter(
      (feature) =>
        selectedIds.has(feature.properties.id) && getGeometryKind(feature.geometry) === 'polygon',
    );
    if (targets.length === 0) return;
    const allZero = targets.every((feature) => feature.properties[key] === 0);
    const value = allZero ? DEFAULT_POLYGON_STYLE[key] : 0;
    const targetIds = new Set(targets.map((feature) => feature.properties.id));
    context.store.setFeatures(
      state.features.map((feature) =>
        targetIds.has(feature.properties.id)
          ? { ...feature, properties: { ...feature.properties, [key]: value } }
          : feature,
      ),
    );
  };

  const getSelectedFeatures = (context: ToolContext): EditorFeature[] => {
    const state = context.store.getState();
    const idSet = new Set(state.selectedFeatureIds);
    return state.features.filter((feature) => idSet.has(feature.properties.id));
  };

  const unionSelected = async (context: ToolContext): Promise<void> => {
    if (multiActionBusy) return;
    const initial = getSelectedFeatures(context);
    const polygons = initial.filter((feature) => getGeometryKind(feature.geometry) === 'polygon');
    if (polygons.length < 2) {
      context.notify('Select at least two polygons to union.', 'error');
      return;
    }
    const snapshotGeometryById = new Map(
      polygons.map((feature) => [feature.properties.id, feature.geometry] as const),
    );
    const firstPolygonId = polygons[0]?.properties.id ?? null;
    if (!firstPolygonId) return;
    multiActionBusy = true;
    try {
      const geometry = await unionPolygonGeometries(polygons.map((feature) => feature.geometry));
      if (!geometry) {
        context.notify('Failed to union polygons.', 'error');
        return;
      }
      const latest = context.store.getState();
      const latestById = new Map(latest.features.map((feature) => [feature.properties.id, feature] as const));
      let unchanged = true;
      for (const [id, snapshotGeometry] of snapshotGeometryById) {
        const current = latestById.get(id);
        if (!current || current.geometry !== snapshotGeometry) {
          unchanged = false;
          break;
        }
      }
      if (!unchanged) {
        context.notify('Selected polygons changed during union.', 'error');
        return;
      }
      const latestFirst = latestById.get(firstPolygonId);
      if (!latestFirst) {
        context.notify('Selected polygons changed during union.', 'error');
        return;
      }
      const polygonIds = new Set(snapshotGeometryById.keys());
      const newId = allocateFeatureId(context.store);
      const result: EditorFeature = {
        type: 'Feature',
        id: newId,
        geometry,
        properties: { ...latestFirst.properties, id: newId },
      };
      const next = latest.features.filter((feature) => !polygonIds.has(feature.properties.id));
      next.push(result);
      context.store.setFeatures(next);
      context.store.setSelectedFeatureId(newId);
      context.notify(`United polygons: ${polygonIds.size}`, 'success');
    } finally {
      multiActionBusy = false;
    }
  };

  const simplifySelected = async (context: ToolContext): Promise<void> => {
    if (multiActionBusy) return;
    const level = brushState.simplifyLevel;
    const levelLabel = level === 'low' ? 'Low' : level === 'high' ? 'High' : 'Medium';
    const initial = getSelectedFeatures(context);
    if (initial.length === 0) return;
    const initialGeometryById = new Map(initial.map((feature) => [feature.properties.id, feature.geometry]));
    multiActionBusy = true;
    try {
      const simplified = await simplifyGeometries(
        initial.map((feature) => feature.geometry),
        level,
      );
      const updatedGeometryById = new Map<string, EditorGeometry>();
      initial.forEach((feature, index) => {
        const geometry = simplified[index];
        if (geometry && geometry !== feature.geometry) {
          updatedGeometryById.set(feature.properties.id, geometry);
        }
      });
      const latest = context.store.getState();
      let changed = false;
      const next = latest.features.map((feature) => {
        const id = feature.properties.id;
        if (!initialGeometryById.has(id)) return feature;
        if (feature.geometry !== initialGeometryById.get(id)) return feature;
        const geometry = updatedGeometryById.get(id);
        if (!geometry) return feature;
        changed = true;
        return { ...feature, geometry };
      });
      if (changed) context.store.setFeatures(next);
      context.notify(`Simplified objects: ${initial.length} (${levelLabel})`, 'success');
    } finally {
      multiActionBusy = false;
    }
  };

  const fixAdjacencySelected = async (context: ToolContext): Promise<void> => {
    if (multiActionBusy) return;
    const initial = getSelectedFeatures(context);
    const polygons = initial.filter((feature) => getGeometryKind(feature.geometry) === 'polygon');
    if (polygons.length < 2) {
      context.notify('Select at least two polygons to fix adjacency.', 'error');
      return;
    }
    const snapshotGeometryById = new Map(
      polygons.map((feature) => [feature.properties.id, feature.geometry] as const),
    );
    multiActionBusy = true;
    try {
      const result = await fixAdjacencyGeometries(
        polygons.map((feature) => feature.geometry),
        ADJACENCY_TOLERANCE_DEG,
      );
      if (!result) {
        context.notify('Failed to fix adjacency.', 'error');
        return;
      }
      if (result.adjustedPolygons === 0) {
        context.notify('No nearby boundaries found.', 'info');
        return;
      }
      const latest = context.store.getState();
      const latestById = new Map(latest.features.map((feature) => [feature.properties.id, feature] as const));
      let unchanged = true;
      for (const [id, snapshotGeometry] of snapshotGeometryById) {
        const current = latestById.get(id);
        if (!current || current.geometry !== snapshotGeometry) {
          unchanged = false;
          break;
        }
      }
      if (!unchanged) {
        context.notify('Selected polygons changed during union.', 'error');
        return;
      }
      const fixedGeometryById = new Map<string, EditorGeometry>();
      polygons.forEach((feature, index) => {
        const geometry = result.geometries[index];
        if (geometry && geometry !== feature.geometry) {
          fixedGeometryById.set(feature.properties.id, geometry);
        }
      });
      if (fixedGeometryById.size === 0) {
        context.notify('No nearby boundaries found.', 'info');
        return;
      }
      const next = latest.features.map((feature) => {
        const geometry = fixedGeometryById.get(feature.properties.id);
        if (!geometry) return feature;
        return { ...feature, geometry };
      });
      context.store.setFeatures(next);
      context.notify(
        `Adjacency fixed: ${result.adjustedPolygons} polygon(s), ${result.adjustedVertices} vertices adjusted, ${result.insertedVertices} inserted`,
        'success',
      );
    } finally {
      multiActionBusy = false;
    }
  };

  const deleteSelected = (context: ToolContext): void => {
    const state = context.store.getState();
    const ids = new Set(state.selectedFeatureIds);
    if (ids.size === 0) return;
    const next = state.features.filter((feature) => !ids.has(feature.properties.id));
    const count = state.features.length - next.length;
    if (count === 0) return;
    context.store.setFeatures(next);
    context.notify(`Deleted objects: ${count}`, 'success');
  };

  /** Central selection synchronization: multi ids drive permanent overlay; <=1 drives Stage 3 single edit. */
  const syncSelectionOverlays = (context: ToolContext): void => {
    const state = context.store.getState();
    const ids = state.selectedFeatureIds;
    const idSet = new Set(ids);
    const matched = state.features.filter((feature) => idSet.has(feature.properties.id));
    if (matched.length > 1) {
      multiSelected = true;
      selectedId = null;
      currentFeature = null;
      setWorkGeometry(null);
      hover = null;
      activeGrid = null;
      resetRenderedState();
      overlayFeatures = EMPTY_OVERLAY_FEATURES;
      context.overlay.setActiveFeature(null);
      context.overlay.setMultiSelection(matched);
      syncEditOverlay(context);
      return;
    }

    multiSelected = false;
    context.overlay.setMultiSelection([]);
    const primaryId = state.selectedFeatureId ?? ids[0] ?? null;
    if (!primaryId) {
      closeMenu();
      clearLocalState(context, true);
      return;
    }
    const next = matched[0] ?? state.features.find((feature) => feature.properties.id === primaryId) ?? null;
    if (!next) {
      closeMenu();
      clearLocalState(context, true);
      return;
    }
    if (selectedId !== primaryId) {
      adoptSelection(context, next);
      return;
    }
    if (next !== currentFeature) {
      if (!currentFeature || next.geometry === currentFeature.geometry) {
        // Style-only update: keep the editing work model and handles untouched.
        currentFeature = next;
      } else {
        adoptSelection(context, next);
      }
    }
  };

  const handleStoreChange = (context: ToolContext): void => {
    const state = context.store.getState();
    const storeSelected = state.selectedFeatureId;
    if (drag) {
      if (
        storeSelected === null &&
        selectedId !== null &&
        !state.features.some((feature) => feature.properties.id === selectedId)
      ) {
        cancelDrag(context);
        clearLocalState(context, true);
      }
      return;
    }
    if (brushDrag) {
      // Selection changes during brush dragging must not rebuild edit overlays synchronously.
      // The multi-selection overlay is updated directly by MapView; edit local state catches
      // up cheaply here for multi-select and fully on drag end.
      if (state.selectedFeatureIds.length > 1 && !multiSelected) {
        // Only re-sync edit-overlay if single-selection handles were actually visible;
        // otherwise the already-uploaded overlay contains just the brush circle.
        const hadVisibleHandles =
          overlayFeatures.length > 0 || selectedId !== null || currentFeature !== null;
        multiSelected = true;
        selectedId = null;
        currentFeature = null;
        setWorkGeometry(null);
        hover = null;
        activeGrid = null;
        resetRenderedState();
        overlayFeatures = EMPTY_OVERLAY_FEATURES;
        context.overlay.setActiveFeature(null);
        if (hadVisibleHandles) syncEditOverlay(context);
      }
      return;
    }
    syncSelectionOverlays(context);
  };

  /* ----------------------------- Brush selection ------------------------- */

  const buildBrushRing = (map: MapLibreMap, center: ScreenPoint, radiusPx: number): LngLatTuple[] => {
    const ring: LngLatTuple[] = [];
    for (let i = 0; i <= BRUSH_CIRCLE_STEPS; i += 1) {
      const angle = (Math.PI * 2 * i) / BRUSH_CIRCLE_STEPS;
      const point = map.unproject([
        center.x + radiusPx * Math.cos(angle),
        center.y + radiusPx * Math.sin(angle),
      ]);
      ring.push([point.lng, point.lat]);
    }
    return ring;
  };

  const setBrushOverlayAt = (context: ToolContext, center: ScreenPoint): void => {
    brushOverlay = brushCircleFeature(buildBrushRing(context.map, center, brushState.radiusPx));
    lastBrushCircleScreen = { x: center.x, y: center.y };
    syncEditOverlay(context);
  };

  const updateBrushCircle = (context: ToolContext, center: ScreenPoint): void => {
    if (!brushState.enabled) {
      lastBrushCircleScreen = null;
      if (brushOverlay) {
        brushOverlay = null;
        syncEditOverlay(context);
      }
      return;
    }
    if (
      brushOverlay &&
      lastBrushCircleScreen &&
      distancePx(center, lastBrushCircleScreen) <= 1
    ) {
      // Cursor has not moved past 1px since the last preview sync.
      return;
    }
    setBrushOverlayAt(context, center);
  };

  const cancelBrushHoverFrame = (): void => {
    if (brushHoverRafId !== null) {
      cancelAnimationFrame(brushHoverRafId);
      brushHoverRafId = null;
    }
    brushHoverScreen = null;
  };

  const scheduleBrushHoverFrame = (context: ToolContext, screen: ScreenPoint): void => {
    brushHoverScreen = { x: screen.x, y: screen.y };
    if (brushHoverRafId !== null) return;
    brushHoverRafId = requestAnimationFrame(() => {
      brushHoverRafId = null;
      const latest = brushHoverScreen;
      brushHoverScreen = null;
      if (!latest || !brushState.enabled || brushDrag || drag) return;
      if (!activeContext || activeContext !== context) return;
      updateBrushCircle(context, latest);
    });
  };

  const cancelBrushSelectionSchedule = (): void => {
    brushSelectionToken += 1;
    pendingBrushSelection = null;
    if (brushSelectionTimer !== null) {
      clearTimeout(brushSelectionTimer);
      brushSelectionTimer = null;
    }
  };

  /** Heavy brush selection evaluation; runs in a separate throttled task after circle paint. */
  const evaluateBrushSelection = (context: ToolContext, screen: ScreenPoint, add: boolean): void => {
    if (!brushState.enabled) return;
    const ring = buildBrushRing(context.map, screen, brushState.radiusPx);
    const circleGeometry = brushCircleFeature(ring).geometry as EditorGeometry;
    const bounds = computeBounds([circleGeometry]);
    if (!bounds) return;
    const state = context.store.getState();
    const current = state.selectedFeatureIds;
    const selectedSet = new Set(current);
    const candidates = queryFeaturesByBounds(state.features, bounds);
    const hitIds = new Set<string>();
    const cameraKey = projectionCameraKey(context.map);
    for (const feature of candidates) {
      const id = feature.properties.id;
      // Already-selected features stay selected on add; unselected features cannot be
      // removed on subtract. Skip their hit tests entirely.
      if (add ? selectedSet.has(id) : !selectedSet.has(id)) continue;
      let hit: boolean | null = null;
      try {
        hit = brushCircleIntersectsGeometry(
          context.map,
          feature.geometry,
          screen,
          brushState.radiusPx,
          cameraKey,
        );
      } catch {
        hit = null;
      }
      if (hit === null) {
        // Rare fallback for unprojectable/invalid geometry.
        try {
          hit = geometriesIntersect(feature.geometry, circleGeometry);
        } catch {
          hit = false;
        }
      }
      if (hit) hitIds.add(id);
    }
    if (hitIds.size === 0) return;
    let next: string[];
    if (add) {
      next = current.slice();
      for (const feature of state.features) {
        const id = feature.properties.id;
        if (hitIds.has(id) && !next.includes(id)) next.push(id);
      }
    } else {
      next = current.filter((id) => !hitIds.has(id));
    }
    const changed =
      next.length !== current.length || next.some((id, index) => id !== current[index]);
    if (changed) context.store.setSelectedFeatureIds(next);
  };

  const runScheduledBrushSelection = (): void => {
    brushSelectionTimer = null;
    const pending = pendingBrushSelection;
    pendingBrushSelection = null;
    if (!pending || pending.token !== brushSelectionToken) return;
    const context = activeContext;
    if (!context || context !== pending.context || brushDrag !== pending.state || !brushState.enabled) {
      return;
    }
    lastBrushSelectionRun = performance.now();
    evaluateBrushSelection(context, pending.screen, pending.add);
  };

  const scheduleBrushSelection = (context: ToolContext, state: BrushDrag): void => {
    const token = ++brushSelectionToken;
    pendingBrushSelection = {
      context,
      state,
      screen: { x: state.latestScreen.x, y: state.latestScreen.y },
      add: state.add,
      token,
    };
    if (brushSelectionTimer !== null) return;
    const elapsed = performance.now() - lastBrushSelectionRun;
    const delay =
      lastBrushSelectionRun === 0 ? 0 : Math.max(0, BRUSH_SELECTION_THROTTLE_MS - elapsed);
    brushSelectionTimer = setTimeout(runScheduledBrushSelection, delay);
  };

  const toggleBrushClick = (context: ToolContext, screen: ScreenPoint, removeOnly: boolean): void => {
    const state = context.store.getState();
    const hit = findFeatureAtWithPriority(
      context.map,
      state.features,
      screen,
      FEATURE_HIT_PX,
      ALL_FEATURE_HIT_LAYERS,
    );
    if (!hit) return;
    const id = hit.properties.id;
    const ids = state.selectedFeatureIds;
    const exists = ids.includes(id);
    if (removeOnly) {
      if (!exists) return;
      context.store.setSelectedFeatureIds(ids.filter((item) => item !== id));
      return;
    }
    if (exists) context.store.setSelectedFeatureIds(ids.filter((item) => item !== id));
    else context.store.setSelectedFeatureIds([...ids, id]);
  };

  const scheduleBrushFrame = (context: ToolContext, state: BrushDrag): void => {
    if (state.rafId !== null) return;
    state.rafId = requestAnimationFrame(() => {
      state.rafId = null;
      if (brushDrag !== state || !brushState.enabled) return;
      // 1) Paint the circle preview first so the next frame can render it.
      setBrushOverlayAt(context, state.latestScreen);
      // 2) Defer hit testing to a separate throttled post-paint macrotask.
      scheduleBrushSelection(context, state);
    });
  };

  const cancelBrushDrag = (context: ToolContext): void => {
    const active = brushDrag;
    if (!active) return;
    brushDrag = null;
    if (active.rafId !== null) {
      cancelAnimationFrame(active.rafId);
      active.rafId = null;
    }
    cancelBrushSelectionSchedule();
    cancelBrushHoverFrame();
    if (!drag) detachWindowMouseUp();
    restoreDragPan(context);
  };

  const finishBrushDrag = (
    context: ToolContext,
    screen: ScreenPoint,
    _lngLat: LngLatTuple,
    removeOnly: boolean,
  ): void => {
    const active = brushDrag;
    if (!active) return;
    if (active.rafId !== null) {
      cancelAnimationFrame(active.rafId);
      active.rafId = null;
    }
    cancelBrushHoverFrame();
    cancelBrushSelectionSchedule();
    const moved = active.moved || distancePx(screen, active.startScreen) > CLICK_DRAG_THRESHOLD_PX;
    brushDrag = null;
    if (!drag) detachWindowMouseUp();
    restoreDragPan(context);
    if (moved) {
      evaluateBrushSelection(context, screen, active.add);
    } else {
      toggleBrushClick(context, screen, removeOnly);
    }
    // Apply overlays for the final selection now that the brush drag has ended.
    syncSelectionOverlays(context);
    const rect = context.map.getCanvas().getBoundingClientRect();
    const insideCanvas =
      screen.x >= 0 && screen.y >= 0 && screen.x <= rect.width && screen.y <= rect.height;
    if (insideCanvas) {
      updateBrushCircle(context, screen);
    } else if (brushOverlay) {
      // Release happened outside the map canvas: clear the brush circle instead of leaving it stale.
      brushOverlay = null;
      lastBrushCircleScreen = null;
      syncEditOverlay(context);
    }
  };

  const isOverSelectedBody = (context: ToolContext, point: ScreenPoint): boolean => {
    if (!selectedId) return false;
    const map = context.map;
    const layerIds = [ACTIVE_FILL_LAYER_ID, ACTIVE_LINE_LAYER_ID].filter((id) => Boolean(map.getLayer(id)));
    if (layerIds.length === 0) return false;
    const pad = 6;
    const rendered = map.queryRenderedFeatures(
      [
        [point.x - pad, point.y - pad],
        [point.x + pad, point.y + pad],
      ],
      { layers: layerIds },
    );
    for (const item of rendered) {
      const props = item.properties as Record<string, unknown> | null | undefined;
      const id =
        props && typeof props === 'object' && typeof props.id === 'string'
          ? props.id
          : typeof item.id === 'string'
            ? item.id
            : null;
      if (id === selectedId) return true;
    }
    return false;
  };

  /* ----------------------------- Dragging -------------------------------- */

  const detachWindowMouseUp = (): void => {
    if (!windowDragListenersAttached) return;
    window.removeEventListener('mouseup', handleWindowMouseUp);
    window.removeEventListener('blur', handleWindowBlur);
    windowDragListenersAttached = false;
  };

  const attachWindowMouseUp = (): void => {
    if (windowDragListenersAttached) return;
    window.addEventListener('mouseup', handleWindowMouseUp);
    window.addEventListener('blur', handleWindowBlur);
    windowDragListenersAttached = true;
  };

  const disableDragPan = (context: ToolContext): void => {
    if (dragPanDisabledByTool) return;
    if (context.map.dragPan.isEnabled()) {
      context.map.dragPan.disable();
      dragPanDisabledByTool = true;
    }
  };

  const restoreDragPan = (context: ToolContext): void => {
    if (!dragPanDisabledByTool) return;
    dragPanDisabledByTool = false;
    context.map.dragPan.enable();
  };

  const endModifierPress = (context: ToolContext): void => {
    if (!modifierPress) return;
    modifierPress = false;
    if (!drag && !brushDrag) detachWindowMouseUp();
    restoreDragPan(context);
  };

  const buildVertexCursorPreview = (
    ring: readonly LngLatTuple[],
    pointIndex: number,
    lngLat: LngLatTuple,
  ): OverlayFeature[] => {
    if (!work) return [];
    const count = ring.length;
    const features: OverlayFeature[] = [];
    if (work.kind === 'polygon') {
      const previous = ring[(pointIndex - 1 + count) % count];
      const next = ring[(pointIndex + 1) % count];
      if (previous) features.push(previewLineFeature(previous, lngLat));
      if (next) features.push(previewLineFeature(lngLat, next));
    } else {
      const previous = pointIndex > 0 ? ring[pointIndex - 1] : undefined;
      const next = pointIndex < count - 1 ? ring[pointIndex + 1] : undefined;
      if (previous) features.push(previewLineFeature(previous, lngLat));
      if (next) features.push(previewLineFeature(lngLat, next));
    }
    return features;
  };

  const processVertexPosition = (
    context: ToolContext,
    dragState: VertexDrag,
    screen: ScreenPoint,
    lngLat: LngLatTuple,
  ): boolean => {
    if (!work) return false;
    if (!dragState.moved) {
      if (distancePx(screen, dragState.startScreen) <= CLICK_DRAG_THRESHOLD_PX) return false;
      dragState.moved = true;
    }
    const snapHit = findNearestVertex(
      context.map,
      context.store.getState().features,
      screen,
      SNAP_RADIUS_PX,
      dragState.targetId,
    );
    let target: LngLatTuple;
    let snapped = false;
    if (snapHit) {
      target = [snapHit[0], snapHit[1]];
      snapped = true;
    } else {
      target = [clampLng(lngLat[0]), clampLat(lngLat[1])];
    }
    const current = getPoint(work, dragState.ref);
    if (current && current[0] === target[0] && current[1] === target[1] && dragState.snapActive === snapped) {
      return false;
    }
    setPoint(work, dragState.ref, target);
    dragState.snapActive = snapped;
    dragState.highlightLngLat = target;
    invalidateEditOverlay();

    // Keep phantom midpoint handles adjacent to the dragged vertex in sync with the live work model.
    const ring = work.parts[dragState.ref.partIndex]?.rings[dragState.ref.ringIndex];
    if (ring && ring.length >= 2) {
      const count = ring.length;
      const startIndex = dragState.ref.pointIndex;
      const segments: number[] = [];
      if (work.kind === 'polygon') {
        segments.push(startIndex, (startIndex - 1 + count) % count);
      } else {
        if (startIndex < count - 1) segments.push(startIndex);
        if (startIndex > 0) segments.push(startIndex - 1);
      }
      for (const segmentIndex of segments) {
        const phantom = phantomFeatures.get(`${dragState.ref.partIndex}:${dragState.ref.ringIndex}:${segmentIndex}`);
        if (!phantom) continue;
        const a = ring[segmentIndex];
        const b = ring[work.kind === 'polygon' ? (segmentIndex + 1) % count : segmentIndex + 1];
        if (!a || !b) continue;
        setFeaturePoint(phantom, [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2]);
      }
    }

    if (dragState.highlight) {
      setFeaturePoint(dragState.highlight, target);
      dragState.highlight.properties.color = snapped ? '#f59e0b' : '#2563eb';
    }
    if (dragState.draggedHandle) setFeaturePoint(dragState.draggedHandle, target);
    if (dragState.large) {
      // Large LOD mode: no active-feature uploads during the drag; show a local
      // previous -> dragged -> next polyline in the cursor overlay instead.
      dragState.cursorPreview = ring ? buildVertexCursorPreview(ring, dragState.ref.pointIndex, target) : [];
      context.overlay.setCursorOverlay(dragState.cursorPreview);
    } else {
      context.overlay.setActiveFeature(createDraftFeature());
    }
    syncEditOverlay(context);
    return true;
  };

  const scheduleVertexFrame = (context: ToolContext, dragState: VertexDrag): void => {
    if (dragState.rafId !== null) return;
    dragState.rafId = requestAnimationFrame(() => {
      dragState.rafId = null;
      if (drag !== dragState) return;
      processVertexPosition(context, dragState, dragState.latestScreen, dragState.latestLngLat);
    });
  };

  const applyWholeDrag = (
    context: ToolContext,
    dragState: WholeDrag,
    screen: ScreenPoint,
    lngLat: LngLatTuple,
  ): void => {
    if (!dragState.moved && distancePx(screen, dragState.startScreen) <= CLICK_DRAG_THRESHOLD_PX) return;
    dragState.moved = true;
    const deltaLng = lngLat[0] - dragState.startLngLat[0];
    const deltaLat = lngLat[1] - dragState.startLngLat[1];
    setWorkGeometry(translateWork(dragState.originalWork, deltaLng, deltaLat));
    context.overlay.setActiveFeature(createDraftFeature());
    // Handles and phantom midpoints must follow the translated geometry every frame.
    rebuildOverlay(context);
  };

  const scheduleWholeFrame = (context: ToolContext, dragState: WholeDrag): void => {
    if (dragState.rafId !== null) return;
    dragState.rafId = requestAnimationFrame(() => {
      dragState.rafId = null;
      if (drag !== dragState) return;
      applyWholeDrag(context, dragState, dragState.latestScreen, dragState.latestLngLat);
    });
  };

  const beginVertexDrag = (
    context: ToolContext,
    ref: VertexRef,
    pointer: PointerSnapshot,
    originalWork: WorkGeometry,
    originalFeature: EditorFeature,
    baseChanged: boolean,
    gridDirty: boolean,
    initialPoint: LngLatTuple,
  ): void => {
    hover = null;
    const dragState: VertexDrag = {
      mode: 'vertex',
      rafId: null,
      targetId: originalFeature.properties.id,
      ref,
      originalWork,
      originalFeature,
      baseChanged,
      startScreen: pointer.screen,
      moved: false,
      latestScreen: pointer.screen,
      latestLngLat: pointer.lngLat,
      snapActive: false,
      highlightLngLat: [initialPoint[0], initialPoint[1]],
      draggedHandle: null,
      highlight: null,
      large: largeFeatureMode,
      cursorPreview: null,
    };
    drag = dragState;
    if (gridDirty) {
      if (largeFeatureMode) activeGrid = null;
      else rebuildActiveGrid(context);
    }
    rebuildOverlay(context);
    if (!dragState.large) context.overlay.setActiveFeature(createDraftFeature());
    disableDragPan(context);
    attachWindowMouseUp();
    setMapCursor(context.map, 'pointer');
  };

  const startVertexDrag = (context: ToolContext, ref: VertexRef, pointer: PointerSnapshot): void => {
    if (!work || !currentFeature) return;
    const point = getPoint(work, ref);
    if (!point) return;
    beginVertexDrag(context, ref, pointer, cloneWork(work), currentFeature, false, false, point);
  };

  const convertPhantomAndStartDrag = (
    context: ToolContext,
    phantomRef: PhantomRef,
    pointer: PointerSnapshot,
  ): void => {
    if (!work || !currentFeature) return;
    const ring = work.parts[phantomRef.partIndex]?.rings[phantomRef.ringIndex];
    if (!ring) return;
    const count = ring.length;
    const a = ring[phantomRef.segmentIndex];
    const bIndex = work.kind === 'polygon' ? (phantomRef.segmentIndex + 1) % count : phantomRef.segmentIndex + 1;
    const b = ring[bIndex];
    if (!a || !b) return;

    const originalWork = cloneWork(work);
    const originalFeature = currentFeature;
    const insertIndex = phantomRef.segmentIndex + 1;
    const midpoint: LngLatTuple = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
    ring.splice(insertIndex, 0, midpoint);
    refreshWorkMetrics();
    const newRef: VertexRef = {
      partIndex: phantomRef.partIndex,
      ringIndex: phantomRef.ringIndex,
      pointIndex: insertIndex,
    };
    beginVertexDrag(context, newRef, pointer, originalWork, originalFeature, true, true, midpoint);
  };

  const startWholeDrag = (
    context: ToolContext,
    feature: EditorFeature,
    pointer: PointerSnapshot,
  ): void => {
    if (!work || !currentFeature) return;
    const hadHover = hover !== null;
    hover = null;
    const dragState: WholeDrag = {
      mode: 'whole',
      rafId: null,
      targetId: feature.properties.id,
      originalWork: cloneWork(work),
      originalFeature: currentFeature,
      startLngLat: [pointer.lngLat[0], pointer.lngLat[1]],
      startScreen: pointer.screen,
      latestScreen: pointer.screen,
      latestLngLat: [pointer.lngLat[0], pointer.lngLat[1]],
      moved: false,
    };
    drag = dragState;
    if (hadHover) rebuildOverlay(context);
    disableDragPan(context);
    attachWindowMouseUp();
    setMapCursor(context.map, 'grabbing');
  };

  const startEmptyDrag = (pointer: PointerSnapshot): void => {
    drag = { mode: 'empty', rafId: null, startScreen: pointer.screen, moved: false };
    attachWindowMouseUp();
  };

  const cancelDrag = (context: ToolContext): void => {
    const activeDrag = drag;
    if (!activeDrag) return;
    drag = null;
    if (activeDrag.rafId !== null) {
      cancelAnimationFrame(activeDrag.rafId);
      activeDrag.rafId = null;
    }
    detachWindowMouseUp();
    restoreDragPan(context);
    if (activeDrag.mode === 'vertex' || activeDrag.mode === 'whole') {
      if (activeDrag.mode === 'vertex') context.overlay.setCursorOverlay([]);
      if (currentFeature) {
        setWorkGeometry(toWorkGeometry(currentFeature.geometry));
        context.overlay.setActiveFeature(currentFeature);
        hover = null;
        activeGrid = null;
        if (!largeFeatureMode) rebuildActiveGrid(context);
        rebuildOverlay(context);
      }
    }
    setMapCursor(context.map, '');
  };

  const windowEventPointer = (event: MouseEvent, context: ToolContext): PointerSnapshot => {
    const rect = context.map.getCanvas().getBoundingClientRect();
    const screen: ScreenPoint = { x: event.clientX - rect.left, y: event.clientY - rect.top };
    const unprojected = context.map.unproject([screen.x, screen.y]).wrap();
    return { screen, lngLat: [unprojected.lng, unprojected.lat] };
  };

  const finishDrag = (context: ToolContext, screen: ScreenPoint, lngLat: LngLatTuple): void => {
    const activeDrag = drag;
    if (!activeDrag) return;
    if (activeDrag.rafId !== null) {
      cancelAnimationFrame(activeDrag.rafId);
      activeDrag.rafId = null;
    }
    detachWindowMouseUp();

    if (activeDrag.mode === 'vertex') {
      processVertexPosition(context, activeDrag, screen, lngLat);
      const originalPoint = getPoint(activeDrag.originalWork, activeDrag.ref);
      const finalPoint = work ? getPoint(work, activeDrag.ref) : null;
      const changed = activeDrag.baseChanged || !sameLngLat(originalPoint, finalPoint);
      drag = null;
      restoreDragPan(context);
      if (activeDrag.large) context.overlay.setCursorOverlay([]);
      if (changed && work) {
        // Single-vertex moves reuse the already-mutated work arrays; phantom inserts rebuild fully.
        applyGeometryCommit(
          context,
          toGeometry(work),
          {},
          { reuseWork: !activeDrag.baseChanged },
        );
      } else {
        setWorkGeometry(cloneWork(activeDrag.originalWork));
        currentFeature = activeDrag.originalFeature;
        context.overlay.setActiveFeature(currentFeature);
        hover = null;
        activeGrid = null;
        if (!largeFeatureMode) rebuildActiveGrid(context);
        rebuildOverlay(context);
      }
      setMapCursor(context.map, '');
      return;
    }

    if (activeDrag.mode === 'whole') {
      applyWholeDrag(context, activeDrag, screen, lngLat);
      const moved = activeDrag.moved;
      drag = null;
      restoreDragPan(context);
      if (moved && work) {
        applyGeometryCommit(context, toGeometry(work), {});
      } else {
        setWorkGeometry(cloneWork(activeDrag.originalWork));
        currentFeature = activeDrag.originalFeature;
        context.overlay.setActiveFeature(currentFeature);
        hover = null;
        activeGrid = null;
        if (!largeFeatureMode) rebuildActiveGrid(context);
        rebuildOverlay(context);
      }
      setMapCursor(context.map, '');
      return;
    }

    const moved = activeDrag.moved || distancePx(screen, activeDrag.startScreen) > CLICK_DRAG_THRESHOLD_PX;
    drag = null;
    restoreDragPan(context);
    if (!moved) deselect(context);
    setMapCursor(context.map, '');
  };

  function handleWindowMouseUp(event: MouseEvent): void {
    if (event.button !== 0) return;
    const context = activeContext;
    if (!context) return;
    if (brushDrag) {
      const pointer = windowEventPointer(event, context);
      finishBrushDrag(context, pointer.screen, pointer.lngLat, event.ctrlKey || event.metaKey);
      return;
    }
    if (modifierPress) {
      endModifierPress(context);
      return;
    }
    if (!drag) return;
    const pointer = windowEventPointer(event, context);
    finishDrag(context, pointer.screen, pointer.lngLat);
  }

  function handleWindowBlur(): void {
    const context = activeContext;
    if (!context) return;
    if (brushDrag) {
      const activeBrush = brushDrag;
      finishBrushDrag(context, activeBrush.latestScreen, activeBrush.latestLngLat, false);
      if (brushOverlay) {
        brushOverlay = null;
        lastBrushCircleScreen = null;
        syncEditOverlay(context);
      }
      return;
    }
    if (modifierPress) {
      endModifierPress(context);
      return;
    }
    const activeDrag = drag;
    if (!activeDrag) return;
    // Releasing the button outside the OS window can swallow mouseup; finish/cancel here.
    if (activeDrag.mode === 'empty') {
      cancelDrag(context);
      return;
    }
    finishDrag(context, activeDrag.latestScreen, activeDrag.latestLngLat);
  }

  const updateHoverAndCursor = (context: ToolContext, point: ScreenPoint, grid: ActiveGrid): void => {
    const vertexHit = grid.vertices.query(point, VERTEX_HIT_PX);
    let nextHover: HoverState = null;
    if (vertexHit) {
      nextHover = { kind: 'vertex', ref: vertexHit.ref };
    } else {
      const phantomHit = grid.phantoms.query(point, PHANTOM_HIT_PX);
      if (phantomHit) nextHover = { kind: 'phantom', ref: phantomHit.ref };
    }
    if (!sameHover(hover, nextHover)) {
      hover = nextHover;
      if (largeFeatureMode && overlayRenderedLarge && !drag) updateLargeHover(context);
      else rebuildOverlay(context);
    }
    if (hover) setMapCursor(context.map, 'pointer');
    else if (isOverSelectedBody(context, point)) setMapCursor(context.map, 'grab');
    else setMapCursor(context.map, '');
  };

  const cancelHoverFrame = (): void => {
    if (hoverRafId !== null) {
      cancelAnimationFrame(hoverRafId);
      hoverRafId = null;
    }
    hoverLatestScreen = null;
  };

  const scheduleHoverFrame = (context: ToolContext, screen: ScreenPoint): void => {
    hoverLatestScreen = { x: screen.x, y: screen.y };
    if (hoverRafId !== null) return;
    hoverRafId = requestAnimationFrame(() => {
      hoverRafId = null;
      const latest = hoverLatestScreen;
      hoverLatestScreen = null;
      if (!latest || !activeContext || activeContext !== context) return;
      if (drag || brushDrag || brushState.enabled || !work || !selectedId) return;
      const grid = ensureActiveGrid(context);
      if (grid) updateHoverAndCursor(context, latest, grid);
    });
  };

  const scheduleLodRefresh = (): void => {
    if (!largeFeatureMode) return;
    if (lodCameraRafId !== null) return;
    lodCameraRafId = requestAnimationFrame(() => {
      lodCameraRafId = null;
      const current = activeContext;
      if (!current || !work || !selectedId || multiSelected || !largeFeatureMode) return;
      if (drag || brushDrag) return;
      const viewport = computeLodViewport(current.map);
      if (viewport.key !== overlayLodKey) rebuildOverlay(current);
    });
  };

  function handleMapCameraSettle(): void {
    if (!activeContext) return;
    scheduleLodRefresh();
  }

  const attachCameraListeners = (context: ToolContext): void => {
    if (cameraListenersAttached) return;
    context.map.on('moveend', handleMapCameraSettle);
    context.map.on('zoomend', handleMapCameraSettle);
    cameraListenersAttached = true;
  };

  const detachCameraListeners = (context: ToolContext): void => {
    if (!cameraListenersAttached) return;
    context.map.off('moveend', handleMapCameraSettle);
    context.map.off('zoomend', handleMapCameraSettle);
    cameraListenersAttached = false;
  };

  return {
    definition: {
      id: 'edit',
      label: 'Edit Vertices',
      description:
        'Click a polygon or line to edit its vertices. Drag vertices or objects; right-click for object actions. Ctrl+click toggles features in the selection. Alt+click cycles overlapping features.',
      icon: 'edit',
      shortcut: 'E',
      available: true,
    },

    onActivate(context) {
      activeContext = context;
      selectedId = null;
      currentFeature = null;
      setWorkGeometry(null);
      hover = null;
      activeGrid = null;
      resetRenderedState();
      overlayFeatures = EMPTY_OVERLAY_FEATURES;
      invalidateEditOverlay();
      drag = null;
      modifierPress = false;
      brushDrag = null;
      brushOverlay = null;
      multiSelected = false;
      lastBrushCircleScreen = null;
      cancelBrushHoverFrame();
      cancelBrushSelectionSchedule();
      cancelBoundsPrewarm();
      prewarmedFeatures = null;
      cancelHoverFrame();
      if (lodCameraRafId !== null) {
        cancelAnimationFrame(lodCameraRafId);
        lodCameraRafId = null;
      }
      dragPanDisabledByTool = false;
      detachWindowMouseUp();
      attachCameraListeners(context);
      menu?.close();

      restoreDoubleClickZoom = context.map.doubleClickZoom.isEnabled();
      if (restoreDoubleClickZoom) context.map.doubleClickZoom.disable();

      brushState = getBrushState();
      unsubscribeBrush?.();
      unsubscribeBrush = subscribeBrush((next) => {
        brushState = next;
        const currentContext = activeContext;
        if (!currentContext) return;
        if (!next.enabled) {
          cancelBrushDrag(currentContext);
          cancelBrushSelectionSchedule();
          cancelBrushHoverFrame();
          lastBrushCircleScreen = null;
          brushOverlay = null;
          syncSelectionOverlays(currentContext);
          syncEditOverlay(currentContext);
          setMapCursor(currentContext.map, '');
        } else {
          scheduleFeatureBoundsPrewarm(currentContext);
          syncSelectionOverlays(currentContext);
          setMapCursor(currentContext.map, 'crosshair');
          if (lastBrushCircleScreen && brushOverlay && !brushDrag) {
            const center = lastBrushCircleScreen;
            lastBrushCircleScreen = null;
            updateBrushCircle(currentContext, center);
          }
        }
      });

      unsubscribeStore?.();
      unsubscribeStore = context.store.subscribe(() => {
        handleStoreChange(context);
        if (brushState.enabled) scheduleFeatureBoundsPrewarm(context);
      });

      syncSelectionOverlays(context);
      if (brushState.enabled) scheduleFeatureBoundsPrewarm(context);
      setMapCursor(context.map, brushState.enabled ? 'crosshair' : '');
    },

    onDeactivate(context) {
      cancelBrushDrag(context);
      cancelBrushSelectionSchedule();
      cancelBoundsPrewarm();
      prewarmedFeatures = null;
      cancelBrushHoverFrame();
      cancelHoverFrame();
      if (lodCameraRafId !== null) {
        cancelAnimationFrame(lodCameraRafId);
        lodCameraRafId = null;
      }
      cancelDrag(context);
      modifierPress = false;
      detachCameraListeners(context);
      detachWindowMouseUp();
      restoreDragPan(context);
      context.overlay.setCursorOverlay([]);
      closeMenu();
      unsubscribeStore?.();
      unsubscribeStore = null;
      unsubscribeBrush?.();
      unsubscribeBrush = null;
      if (getBrushState().enabled) setBrushEnabled(false);
      brushState = getBrushState();
      if (restoreDoubleClickZoom) {
        context.map.doubleClickZoom.enable();
        restoreDoubleClickZoom = false;
      }
      selectedId = null;
      currentFeature = null;
      setWorkGeometry(null);
      hover = null;
      activeGrid = null;
      resetRenderedState();
      overlayFeatures = EMPTY_OVERLAY_FEATURES;
      invalidateEditOverlay();
      brushOverlay = null;
      lastBrushCircleScreen = null;
      multiSelected = false;
      context.overlay.setMultiSelection([]);
      syncEditOverlay(context);
      activeContext = null;
      setMapCursor(context.map, '');
    },

    onMouseDown(event, context) {
      closeMenu();
      if (event.originalEvent.button !== 0) return;
      if (drag) cancelDrag(context);

      if (brushState.enabled) {
        if (brushDrag) cancelBrushDrag(context);
        const pointer: PointerSnapshot = { screen: screenPointOf(event), lngLat: eventLngLat(event) };
        brushDrag = {
          rafId: null,
          startScreen: pointer.screen,
          latestScreen: pointer.screen,
          latestLngLat: pointer.lngLat,
          moved: false,
          add: !(event.originalEvent.ctrlKey || event.originalEvent.metaKey),
        };
        disableDragPan(context);
        attachWindowMouseUp();
        setMapCursor(context.map, 'crosshair');
        return;
      }

      const pointer: PointerSnapshot = { screen: screenPointOf(event), lngLat: eventLngLat(event) };

      if (isSelectionToggleModifier(event)) {
        if (modifierPress) endModifierPress(context);
        modifierPress = true;
        disableDragPan(context);
        attachWindowMouseUp();
        const state = context.store.getState();
        const hit = findFeatureAtWithPriority(
          context.map,
          state.features,
          pointer.screen,
          FEATURE_HIT_PX,
          ALL_FEATURE_HIT_LAYERS,
        );
        if (hit) toggleFeatureSelectionByModifier(context, hit.properties.id);
        return;
      }

      if (isAltModifier(event)) {
        // Mirror the Ctrl branch: suppress pan/drag for the whole Alt press, even with no hit,
        // so an empty Alt click neither pans nor falls through to empty-drag deselection.
        if (modifierPress) endModifierPress(context);
        modifierPress = true;
        disableDragPan(context);
        attachWindowMouseUp();
        const state = context.store.getState();
        const ordered = findFeaturesAtPriority(
          context.map,
          state.features,
          pointer.screen,
          FEATURE_HIT_PX,
          ALL_FEATURE_HIT_LAYERS,
        );
        if (ordered.length === 0) return;
        const next = nextCyclicFeature(ordered, state.selectedFeatureId) ?? ordered[0];
        if (next) {
          selectFeature(context, next);
          if (ordered.length > 1) {
            const position = ordered.indexOf(next) + 1;
            context.notify(`Overlapping feature ${position} of ${ordered.length}.`, 'info');
          }
        }
        return;
      }

      if (work && selectedId && !multiSelected) {
        const grid = ensureActiveGrid(context);
        if (grid) {
          const vertexHit = grid.vertices.query(pointer.screen, VERTEX_HIT_PX);
          if (vertexHit) {
            startVertexDrag(context, vertexHit.ref, pointer);
            return;
          }
          const phantomHit = grid.phantoms.query(pointer.screen, PHANTOM_HIT_PX);
          if (phantomHit) {
            convertPhantomAndStartDrag(context, phantomHit.ref, pointer);
            return;
          }
        }
      }

      const features = context.store.getState().features;
      const hit = findFeatureAtWithPriority(
        context.map,
        features,
        pointer.screen,
        FEATURE_HIT_PX,
        ALL_FEATURE_HIT_LAYERS,
      );
      if (hit) {
        const state = context.store.getState();
        const selectedInMulti =
          multiSelected && state.selectedFeatureIds.includes(hit.properties.id);
        if (selectedInMulti || selectedId !== hit.properties.id) {
          selectFeature(context, hit);
        } else if (currentFeature !== hit) {
          if (currentFeature && currentFeature.geometry === hit.geometry) currentFeature = hit;
          else adoptSelection(context, hit);
        }
        if (!multiSelected) {
          const grid = ensureActiveGrid(context);
          const afterSelectVertex = grid?.vertices.query(pointer.screen, VERTEX_HIT_PX) ?? null;
          if (afterSelectVertex) {
            startVertexDrag(context, afterSelectVertex.ref, pointer);
            return;
          }
          startWholeDrag(context, hit, pointer);
        }
        return;
      }

      startEmptyDrag(pointer);
    },

    onMouseMove(event, context) {
      const screen = screenPointOf(event);
      const lngLat = eventLngLat(event);

      if (brushState.enabled) {
        if (brushDrag) {
          if ((event.originalEvent.buttons & 1) === 0) {
            finishBrushDrag(context, screen, lngLat, false);
            return;
          }
          brushDrag.latestScreen = screen;
          brushDrag.latestLngLat = lngLat;
          if (distancePx(screen, brushDrag.startScreen) > CLICK_DRAG_THRESHOLD_PX) brushDrag.moved = true;
          if (brushDrag.moved) scheduleBrushFrame(context, brushDrag);
          return;
        }
        scheduleBrushHoverFrame(context, screen);
        setMapCursor(context.map, 'crosshair');
        return;
      }

      if (modifierPress) {
        if ((event.originalEvent.buttons & 1) === 0) endModifierPress(context);
        return;
      }

      const activeDrag = drag;
      if (activeDrag) {
        // Button released outside the canvas/window: finish at the current pointer instead of sticking to hover.
        if ((event.originalEvent.buttons & 1) === 0) {
          finishDrag(context, screen, lngLat);
          return;
        }
        if (activeDrag.mode === 'vertex') {
          activeDrag.latestScreen = screen;
          activeDrag.latestLngLat = lngLat;
          scheduleVertexFrame(context, activeDrag);
          return;
        }
        if (activeDrag.mode === 'whole') {
          activeDrag.latestScreen = screen;
          activeDrag.latestLngLat = lngLat;
          scheduleWholeFrame(context, activeDrag);
          return;
        }
        if (distancePx(screen, activeDrag.startScreen) > CLICK_DRAG_THRESHOLD_PX) activeDrag.moved = true;
        return;
      }

      if (!work || !selectedId) {
        setMapCursor(context.map, '');
        return;
      }
      scheduleHoverFrame(context, screen);
    },

    onMouseUp(event, context) {
      if (event.originalEvent.button !== 0) return;
      if (brushDrag) {
        const original = event.originalEvent;
        finishBrushDrag(
          context,
          screenPointOf(event),
          eventLngLat(event),
          original.ctrlKey || original.metaKey,
        );
        return;
      }
      if (!drag) return;
      finishDrag(context, screenPointOf(event), eventLngLat(event));
    },

    onContextMenu(event, context) {
      event.preventDefault();
      const contextMenuOriginal = event.originalEvent;
      if (contextMenuOriginal.ctrlKey && contextMenuOriginal.button === 0) return;
      closeMenu();
      if (drag || brushDrag) return;

      const state = context.store.getState();
      if (state.selectedFeatureIds.length > 1) {
        const point = screenPointOf(event);
        const original = event.originalEvent;
        const rect = context.map.getCanvas().getBoundingClientRect();
        const clientX = typeof original.clientX === 'number' ? original.clientX : rect.left + point.x;
        const clientY = typeof original.clientY === 'number' ? original.clientY : rect.top + point.y;
        const selectedIdSet = new Set(state.selectedFeatureIds);
        const selected = state.features.filter((feature) => selectedIdSet.has(feature.properties.id));
        let polygonCount = 0;
        let lineCount = 0;
        for (const feature of selected) {
          if (getGeometryKind(feature.geometry) === 'polygon') polygonCount += 1;
          else lineCount += 1;
        }
        const header =
          lineCount > 0
            ? `Selected polygons: ${polygonCount}, lines: ${lineCount}`
            : `Selected polygons: ${polygonCount}`;
        const allPolygons = selected.length > 0 && lineCount === 0;
        const menuItems: ObjectMenuItem[] = [{ label: header }];
        if (allPolygons) {
          menuItems.push(
            {
              label: 'Remove border',
              checked: selected.every((feature) => feature.properties.strokeWidth === 0),
              onSelect: () => updateSelectedPolygonStyle(context, 'strokeWidth'),
            },
            {
              label: 'Remove fill',
              checked: selected.every((feature) => feature.properties.fillOpacity === 0),
              onSelect: () => updateSelectedPolygonStyle(context, 'fillOpacity'),
            },
          );
        }
        menuItems.push(
          { label: 'Union', onSelect: () => void unionSelected(context) },
          { label: 'Simplify', onSelect: () => void simplifySelected(context) },
          { label: 'Fix adjacency', onSelect: () => void fixAdjacencySelected(context) },
          { label: 'Delete selected', onSelect: () => deleteSelected(context) },
        );
        getMenu().open(
          clientX,
          clientY,
          menuItems,
          () => {
            if (activeContext) setMapCursor(activeContext.map, '');
          },
        );
        return;
      }

      const point = screenPointOf(event);

      if (work && selectedId) {
        const grid = ensureActiveGrid(context);
        const vertexHit = grid?.vertices.query(point, VERTEX_HIT_PX) ?? null;
        if (vertexHit) {
          deleteVertexAt(context, vertexHit.ref);
          return;
        }
      }

      const features = context.store.getState().features;
      let target = findFeatureAtWithPriority(context.map, features, point, FEATURE_HIT_PX, ALL_FEATURE_HIT_LAYERS);
      if (!target && work && selectedId && currentFeature) {
        const grid = ensureActiveGrid(context);
        if (grid?.phantoms.query(point, PHANTOM_HIT_PX)) target = currentFeature;
      }
      if (!target) return;

      if (selectedId !== target.properties.id) {
        selectFeature(context, target);
      } else if (currentFeature !== target) {
        if (currentFeature && currentFeature.geometry === target.geometry) currentFeature = target;
        else adoptSelection(context, target);
      }

      const targetId = target.properties.id;
      const original = event.originalEvent;
      const rect = context.map.getCanvas().getBoundingClientRect();
      const clientX = typeof original.clientX === 'number' ? original.clientX : rect.left + point.x;
      const clientY = typeof original.clientY === 'number' ? original.clientY : rect.top + point.y;

      const singleMenuItems: ObjectMenuItem[] = [];
      if (getGeometryKind(target.geometry) === 'polygon') {
        singleMenuItems.push(
          {
            label: 'Remove border',
            checked: target.properties.strokeWidth === 0,
            onSelect: () => toggleFeatureStroke(context, targetId),
          },
          {
            label: 'Remove fill',
            checked: target.properties.fillOpacity === 0,
            onSelect: () => toggleFeatureFill(context, targetId),
          },
        );
      }
      singleMenuItems.push(
        { label: 'Delete object', onSelect: () => deleteObject(context, targetId) },
        { label: 'Duplicate', onSelect: () => duplicateObject(context, targetId) },
        { label: 'Simplify', onSelect: () => simplifyObject(context, targetId) },
      );

      getMenu().open(
        clientX,
        clientY,
        singleMenuItems,
        () => {
          if (activeContext) setMapCursor(activeContext.map, '');
        },
      );
    },

    onKeyDown(event, context) {
      if (event.key !== 'Escape' || event.ctrlKey || event.metaKey || event.altKey) return false;
      if (brushDrag) {
        cancelBrushDrag(context);
        syncSelectionOverlays(context);
        return true;
      }
      if (brushState.enabled) {
        setBrushEnabled(false);
        return true;
      }
      if (drag) {
        cancelDrag(context);
        return true;
      }
      if (menu?.isOpen()) {
        menu.close();
        return true;
      }
      if (selectedId || context.store.getState().selectedFeatureIds.length > 0) {
        deselect(context);
        return true;
      }
      return false;
    },

    cancelInProgress(context) {
      if (brushDrag) {
        cancelBrushDrag(context);
        syncSelectionOverlays(context);
        return true;
      }
      if (drag) {
        // cancelDrag restores detached work/listeners so trailing mouseup commits nothing;
        // selection stays in the store and a successful undo/redo resyncs via syncSelectionOverlays.
        cancelDrag(context);
        return true;
      }
      return false;
    },
  };
}

export const editTool: Tool = createEditTool();
