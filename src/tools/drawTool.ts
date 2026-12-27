import type { Map as MapLibreMap } from 'maplibre-gl';
import type { OverlayFeature, Tool, ToolContext } from './types';
import {
  SNAP_RADIUS_PX,
  allocateFeatureId,
  createStyledFeature,
  distancePx,
  eventLngLat,
  lineGeometry,
  polygonGeometry,
  previewLineFeature,
  projectPoint,
  screenPointOf,
  setMapCursor,
  vertexFeature,
  type LngLatTuple,
  type ScreenPoint,
} from './toolUtils';

// Swallows trailing click events of a double-click that already closed a polygon,
// but only at the closure point so a quick new click elsewhere still starts a draft.
const IGNORE_AFTER_CLOSE_MS = 450;

interface CursorSnapshot {
  point: ScreenPoint;
  lngLat: LngLatTuple;
}

export function createDrawTool(): Tool {
  let points: LngLatTuple[] = [];
  let draftId: string | null = null;
  let snapIndex: number | null = null;
  let lastCursor: CursorSnapshot | null = null;
  let suppressClicksUntil = 0;
  let suppressClickPoint: ScreenPoint | null = null;
  let restoreDoubleClickZoom = false;

  const findSnapIndex = (map: MapLibreMap, cursor: ScreenPoint): number | null => {
    let bestIndex: number | null = null;
    let bestDistance = Number.POSITIVE_INFINITY;
    for (let i = 0; i < points.length; i += 1) {
      const point = points[i];
      if (!point) continue;
      const distance = distancePx(cursor, projectPoint(map, point));
      if (distance <= SNAP_RADIUS_PX && distance < bestDistance) {
        bestDistance = distance;
        bestIndex = i;
      }
    }
    return bestIndex;
  };

  const shouldSuppressClick = (point: ScreenPoint): boolean => {
    if (performance.now() >= suppressClicksUntil || suppressClickPoint === null) return false;
    return distancePx(point, suppressClickPoint) <= SNAP_RADIUS_PX;
  };

  const updateActiveFeature = (context: ToolContext): void => {
    if (points.length < 2 || draftId === null) {
      context.overlay.setActiveFeature(null);
      return;
    }
    context.overlay.setActiveFeature(createStyledFeature(draftId, lineGeometry(points)));
  };

  const renderOverlay = (context: ToolContext, cursor: CursorSnapshot): void => {
    if (points.length === 0) {
      snapIndex = null;
      context.overlay.setCursorOverlay([]);
      setMapCursor(context.map, 'crosshair');
      return;
    }

    const index = findSnapIndex(context.map, cursor.point);
    snapIndex = index;
    const features: OverlayFeature[] = [];

    for (let i = 0; i < points.length; i += 1) {
      const point = points[i];
      if (!point) continue;
      features.push(vertexFeature(point, { snapped: i === index, first: i === 0 }));
    }

    const lastPoint = points[points.length - 1];
    if (lastPoint) {
      const snapPoint = index !== null ? points[index] : undefined;
      const target = snapPoint ?? cursor.lngLat;
      const targetScreen = snapPoint ? projectPoint(context.map, snapPoint) : cursor.point;
      if (distancePx(targetScreen, projectPoint(context.map, lastPoint)) > 0.5) {
        features.push(previewLineFeature(lastPoint, target));
      }
    }

    context.overlay.setCursorOverlay(features);
    setMapCursor(context.map, index === 0 && points.length >= 3 ? 'pointer' : 'crosshair');
  };

  const clearDraft = (context: ToolContext): void => {
    points = [];
    draftId = null;
    snapIndex = null;
    lastCursor = null;
    context.overlay.setActiveFeature(null);
    context.overlay.setCursorOverlay([]);
    setMapCursor(context.map, 'crosshair');
  };

  const finishLine = (context: ToolContext): void => {
    if (points.length < 2) {
      context.notify('A line needs at least 2 vertices.', 'info');
      clearDraft(context);
      return;
    }
    const id = draftId ?? allocateFeatureId(context.store);
    const feature = createStyledFeature(id, lineGeometry(points));
    context.store.addFeatures([feature]);
    clearDraft(context);
  };

  return {
    definition: {
      id: 'draw',
      label: 'Draw Polygon / Line',
      description:
        'Click to add vertices. Click the first vertex to close a polygon; Enter, Esc, or double-click finishes a line.',
      icon: 'polygon',
      shortcut: 'P',
      available: true,
    },

    onActivate(context) {
      points = [];
      draftId = null;
      snapIndex = null;
      lastCursor = null;
      suppressClicksUntil = 0;
      suppressClickPoint = null;
      context.overlay.setActiveFeature(null);
      context.overlay.setCursorOverlay([]);
      setMapCursor(context.map, 'crosshair');
      // Double-click is the finish gesture, so disable MapLibre's double-click zoom while active.
      restoreDoubleClickZoom = context.map.doubleClickZoom.isEnabled();
      if (restoreDoubleClickZoom) context.map.doubleClickZoom.disable();
    },

    onDeactivate(context) {
      clearDraft(context);
      suppressClicksUntil = 0;
      suppressClickPoint = null;
      if (restoreDoubleClickZoom) {
        context.map.doubleClickZoom.enable();
        restoreDoubleClickZoom = false;
      }
      setMapCursor(context.map, '');
    },

    onMouseMove(event, context) {
      const cursor = { point: screenPointOf(event), lngLat: eventLngLat(event) };
      lastCursor = cursor;
      if (points.length === 0) {
        if (snapIndex !== null) {
          snapIndex = null;
          context.overlay.setCursorOverlay([]);
          setMapCursor(context.map, 'crosshair');
        }
        return;
      }
      renderOverlay(context, cursor);
    },

    onClick(event, context) {
      if (event.originalEvent.button !== 0) return;

      const cursor = { point: screenPointOf(event), lngLat: eventLngLat(event) };
      if (shouldSuppressClick(cursor.point)) return;
      lastCursor = cursor;
      const index = findSnapIndex(context.map, cursor.point);

      if (index !== null) {
        // First vertex closes the ring; with fewer than 3 placed vertices it cannot be a polygon.
        if (index === 0 && points.length > 1) {
          if (points.length < 3) {
            context.notify('A polygon needs at least 3 vertices.', 'info');
            return;
          }
          const id = draftId ?? allocateFeatureId(context.store);
          const feature = createStyledFeature(id, polygonGeometry(points));
          context.store.addFeatures([feature]);
          clearDraft(context);
          suppressClicksUntil = performance.now() + IGNORE_AFTER_CLOSE_MS;
          suppressClickPoint = cursor.point;
          return;
        }
        // Any other existing vertex is a snap target only: never duplicate it and never close
        // the ring on it. Clicking the last vertex (e.g. a double-click) is a no-op.
        return;
      }

      if (points.length === 0) draftId = allocateFeatureId(context.store);
      points.push(cursor.lngLat);
      updateActiveFeature(context);
      renderOverlay(context, cursor);
    },

    onDblClick(event, context) {
      if (event.originalEvent.button !== 0) return;
      if (shouldSuppressClick(screenPointOf(event))) return;
      finishLine(context);
    },

    onKeyDown(event, context) {
      if (event.ctrlKey || event.metaKey || event.altKey) return false;
      if (event.key === 'Enter' || event.key === 'Escape') {
        // Stage 2 spec: Escape also finishes an open polyline without closing it.
        finishLine(context);
        return true;
      }
      if (event.key === 'Backspace') {
        if (points.length === 0) return false;
        points.pop();
        if (points.length === 0) {
          clearDraft(context);
          return true;
        }
        updateActiveFeature(context);
        if (lastCursor) {
          renderOverlay(context, lastCursor);
        } else {
          context.overlay.setCursorOverlay(points.map((point, index) => vertexFeature(point, { first: index === 0 })));
          setMapCursor(context.map, 'crosshair');
        }
        return true;
      }
      return false;
    },

    cancelInProgress(context) {
      if (points.length === 0) return false;
      clearDraft(context);
      return true;
    },
  };
}

export const drawTool: Tool = createDrawTool();
