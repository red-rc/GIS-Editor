import type { Polygon } from 'geojson';
import type { Map as MapLibreMap } from 'maplibre-gl';
import {
  computeBounds,
  findEnclosedCavity,
  isOnFeatureBoundary,
  pointInEditorPolygon,
  type Bounds,
} from '../services/geometryOps';
import { DEFAULT_POLYGON_STYLE } from '../services/geojson';
import type { EditorFeature } from '../store/mapStore';
import { getBucketStyle } from '../ui/bucketBar';
import type { Tool, ToolContext } from './types';
import {
  allocateFeatureId,
  eventLngLat,
  screenPointOf,
  setMapCursor,
  type LngLatTuple,
  type ScreenPoint,
} from './toolUtils';
import {
  prepareFeatureBoundsIndex,
  queryFeaturesByBounds,
} from './spatialIndex';

/** Enough doublings to grow a local click box at max zoom into the whole world. */
const MAX_CAVITY_ITERATIONS = 32;
const BOUNDS_EPS = 1e-12;
/** Half-extent in CSS pixels of the local click box used to gather initial candidates. */
const LOCAL_CLICK_HALF_EXTENT_PX = 64;

function clampNumber(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function wrapLongitude(lng: number): number {
  return ((((lng + 180) % 360) + 360) % 360) - 180;
}

function viewportBounds(map: MapLibreMap): Bounds {
  const bounds = map.getBounds();
  const west = clampNumber(bounds.getWest(), -180, 180);
  const south = clampNumber(bounds.getSouth(), -90, 90);
  const east = clampNumber(bounds.getEast(), -180, 180);
  const north = clampNumber(bounds.getNorth(), -90, 90);
  return [
    [Math.min(west, east), Math.min(south, north)],
    [Math.max(west, east), Math.max(south, north)],
  ];
}

/**
 * Small lng/lat box around the clicked screen point. Every feature containing the click
 * (point-in-polygon) or touching it (boundary) has its bounding box overlapping this box,
 * so local candidates stay complete while far fewer unrelated features are inspected.
 * Falls back to the full viewport when the box would cross the antimeridian or is invalid.
 */
function localClickBounds(
  map: MapLibreMap,
  screen: ScreenPoint,
  click: LngLatTuple,
  fallback: Bounds,
): Bounds {
  const pad = LOCAL_CLICK_HALF_EXTENT_PX + 2;
  const corners: [number, number][] = [
    [screen.x - pad, screen.y - pad],
    [screen.x + pad, screen.y - pad],
    [screen.x + pad, screen.y + pad],
    [screen.x - pad, screen.y + pad],
  ];
  let minLng = Infinity;
  let minLat = Infinity;
  let maxLng = -Infinity;
  let maxLat = -Infinity;
  for (const corner of corners) {
    const lngLat = map.unproject(corner);
    if (!Number.isFinite(lngLat.lng) || !Number.isFinite(lngLat.lat)) return fallback;
    const lng = wrapLongitude(lngLat.lng);
    const lat = clampNumber(lngLat.lat, -90, 90);
    if (lng < minLng) minLng = lng;
    if (lng > maxLng) maxLng = lng;
    if (lat < minLat) minLat = lat;
    if (lat > maxLat) maxLat = lat;
  }
  // Wrapped corners that jump across +/-180 span more than half the world.
  if (!(maxLng - minLng <= 180) || !(maxLat >= minLat)) return fallback;
  const clickLng = wrapLongitude(click[0]);
  if (
    clickLng < minLng - BOUNDS_EPS ||
    clickLng > maxLng + BOUNDS_EPS ||
    click[1] < minLat - BOUNDS_EPS ||
    click[1] > maxLat + BOUNDS_EPS
  ) {
    return fallback;
  }
  return [
    [clampNumber(minLng, -180, 180), clampNumber(minLat, -90, 90)],
    [clampNumber(maxLng, -180, 180), clampNumber(maxLat, -90, 90)],
  ];
}

function boundsContain(outer: Bounds, inner: Bounds): boolean {
  return (
    inner[0][0] >= outer[0][0] - BOUNDS_EPS &&
    inner[0][1] >= outer[0][1] - BOUNDS_EPS &&
    inner[1][0] <= outer[1][0] + BOUNDS_EPS &&
    inner[1][1] <= outer[1][1] + BOUNDS_EPS
  );
}

function expandBoundsAroundClick(bounds: Bounds, click: LngLatTuple): Bounds {
  const halfLng = Math.max(
    Math.abs(click[0] - bounds[0][0]),
    Math.abs(bounds[1][0] - click[0]),
    1e-6,
  );
  const halfLat = Math.max(
    Math.abs(click[1] - bounds[0][1]),
    Math.abs(bounds[1][1] - click[1]),
    1e-6,
  );
  const nextHalfLng = halfLng * 2;
  const nextHalfLat = halfLat * 2;
  return [
    [Math.max(-180, click[0] - nextHalfLng), Math.max(-90, click[1] - nextHalfLat)],
    [Math.min(180, click[0] + nextHalfLng), Math.min(90, click[1] + nextHalfLat)],
  ];
}

function isSupportedGeometry(feature: EditorFeature): boolean {
  const type = feature.geometry.type;
  return (
    type === 'Polygon' ||
    type === 'MultiPolygon' ||
    type === 'LineString' ||
    type === 'MultiLineString'
  );
}

function findCavityForClick(
  features: readonly EditorFeature[],
  initialBounds: Bounds,
  click: LngLatTuple,
  clickPair: [number, number],
): Polygon | null {
  let bounds = initialBounds;
  const cavityCache = new Map<string, Polygon | null>();
  for (let iteration = 0; iteration < MAX_CAVITY_ITERATIONS; iteration += 1) {
    const candidates = queryFeaturesByBounds(features, bounds).filter(isSupportedGeometry);
    const cacheKey = candidates.map((feature) => feature.properties.id).join('\u0000');
    let candidate: Polygon | null;
    if (cavityCache.has(cacheKey)) {
      candidate = cavityCache.get(cacheKey) ?? null;
    } else {
      candidate = findEnclosedCavity(
        clickPair,
        candidates.map((feature) => feature.geometry),
      );
      cavityCache.set(cacheKey, candidate);
    }
    if (candidate) {
      const cavityBounds = computeBounds([candidate]);
      if (cavityBounds && boundsContain(bounds, cavityBounds)) return candidate;
    }
    if (iteration === MAX_CAVITY_ITERATIONS - 1) break;
    if (candidate === null && candidates.length === features.length) break;
    const nextBounds = expandBoundsAroundClick(bounds, click);
    if (
      nextBounds[0][0] === bounds[0][0] &&
      nextBounds[0][1] === bounds[0][1] &&
      nextBounds[1][0] === bounds[1][0] &&
      nextBounds[1][1] === bounds[1][1]
    ) {
      break;
    }
    bounds = nextBounds;
  }
  return null;
}

function fillAt(context: ToolContext, click: LngLatTuple, screen: ScreenPoint): void {
  const state = context.store.getState();
  const features = state.features;
  const clickPair: [number, number] = [click[0], click[1]];
  const localBounds = localClickBounds(context.map, screen, click, viewportBounds(context.map));
  const candidates = queryFeaturesByBounds(features, localBounds);

  if (
    isOnFeatureBoundary(
      clickPair,
      candidates.map((feature) => feature.geometry),
    )
  ) {
    return;
  }

  // Topmost (last in store) polygon containing the click: restyle fill only.
  for (let i = candidates.length - 1; i >= 0; i -= 1) {
    const feature = candidates[i];
    if (!feature) continue;
    if (feature.geometry.type !== 'Polygon' && feature.geometry.type !== 'MultiPolygon') continue;
    if (!pointInEditorPolygon(clickPair, feature.geometry)) continue;
    const style = getBucketStyle();
    if (
      feature.properties.fill === style.fill &&
      feature.properties.fillOpacity === style.fillOpacity
    ) {
      return;
    }
    const next = features.map((item) => {
      if (item.properties.id !== feature.properties.id) return item;
      return {
        ...item,
        properties: {
          ...item.properties,
          fill: style.fill,
          fillOpacity: style.fillOpacity,
        },
      };
    });
    context.store.setFeatures(next);
    return;
  }

  const cavity = findCavityForClick(features, localBounds, click, clickPair);
  if (!cavity) {
    context.notify('Area is not closed', 'info');
    return;
  }

  const style = getBucketStyle();
  const id = allocateFeatureId(context.store);
  const feature: EditorFeature = {
    type: 'Feature',
    id,
    geometry: cavity,
    properties: {
      id,
      stroke: DEFAULT_POLYGON_STYLE.stroke,
      strokeWidth: 0,
      fill: style.fill,
      fillOpacity: style.fillOpacity,
    },
  };
  context.store.addFeatures([feature]);
}

export function createBucketTool(): Tool {
  let busy = false;
  let restoreDoubleClickZoom = false;
  let activeContext: ToolContext | null = null;
  let unsubscribeStore: (() => void) | null = null;
  let boundsPrewarmTimer: ReturnType<typeof setTimeout> | null = null;
  let prewarmedFeatures: readonly EditorFeature[] | null = null;
  let boundsPrewarmTarget: readonly EditorFeature[] | null = null;

  const cancelBoundsPrewarm = (): void => {
    if (boundsPrewarmTimer !== null) {
      clearTimeout(boundsPrewarmTimer);
      boundsPrewarmTimer = null;
    }
    boundsPrewarmTarget = null;
  };

  /** Prewarm the cached feature-bounds index off the first bucket click. */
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

  return {
    definition: {
      id: 'bucket',
      label: 'Bucket Fill',
      description: 'Fill an enclosed area with a new polygon.',
      icon: 'bucket',
      shortcut: 'B',
      available: true,
    },

    onActivate(context) {
      busy = false;
      activeContext = context;
      cancelBoundsPrewarm();
      prewarmedFeatures = null;
      unsubscribeStore?.();
      unsubscribeStore = context.store.subscribe(() => {
        scheduleFeatureBoundsPrewarm(context);
      });
      scheduleFeatureBoundsPrewarm(context);
      context.overlay.setCursorOverlay([]);
      setMapCursor(context.map, 'crosshair');
      restoreDoubleClickZoom = context.map.doubleClickZoom.isEnabled();
      if (restoreDoubleClickZoom) context.map.doubleClickZoom.disable();
    },

    onDeactivate(context) {
      busy = false;
      cancelBoundsPrewarm();
      prewarmedFeatures = null;
      unsubscribeStore?.();
      unsubscribeStore = null;
      activeContext = null;
      context.overlay.setCursorOverlay([]);
      if (restoreDoubleClickZoom) {
        context.map.doubleClickZoom.enable();
        restoreDoubleClickZoom = false;
      }
      setMapCursor(context.map, '');
    },

    onMouseDown(event, context) {
      if (event.originalEvent.button !== 0) return;
      if (busy) return;
      busy = true;
      try {
        fillAt(context, eventLngLat(event), screenPointOf(event));
      } catch {
        context.notify('Failed to fill the area.', 'error');
      } finally {
        busy = false;
      }
    },
  };
}

export const bucketTool: Tool = createBucketTool();
