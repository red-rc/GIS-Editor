import type { Tool, ToolContext } from './types';
import {
  allocateFeatureId,
  createStyledFeature,
  distancePx,
  eventLngLat,
  lineGeometry,
  polygonGeometry,
  projectPoint,
  screenPointOf,
  setMapCursor,
  vertexFeature,
  type LngLatTuple,
  type ScreenPoint,
} from './toolUtils';

const MIN_STEP_PX = 20;
const CLOSE_RADIUS_PX = 15;

type StartMarkerState = 'none' | 'normal' | 'snapped';

export function createFreehandTool(): Tool {
  let drawing = false;
  let points: LngLatTuple[] = [];
  let draftId: string | null = null;
  let startMarkerState: StartMarkerState = 'none';
  let restoreDragPan = false;
  let restoreDoubleClickZoom = false;
  let activeContext: ToolContext | null = null;

  const updateActiveFeature = (context: ToolContext): void => {
    if (points.length < 2 || draftId === null) {
      context.overlay.setActiveFeature(null);
      return;
    }
    context.overlay.setActiveFeature(createStyledFeature(draftId, lineGeometry(points)));
  };

  const isNearStart = (context: ToolContext, cursor: ScreenPoint): boolean => {
    const start = points[0];
    if (!start || points.length < 3) return false;
    return distancePx(cursor, projectPoint(context.map, start)) <= CLOSE_RADIUS_PX;
  };

  const syncStartMarker = (context: ToolContext, highlighted: boolean): void => {
    const nextState: StartMarkerState =
      points.length === 0 ? 'none' : highlighted ? 'snapped' : 'normal';
    if (nextState === startMarkerState) return;
    startMarkerState = nextState;
    const start = points[0];
    if (nextState === 'none' || !start) {
      context.overlay.setCursorOverlay([]);
      return;
    }
    context.overlay.setCursorOverlay([vertexFeature(start, { snapped: nextState === 'snapped', first: true })]);
  };

  const resetStroke = (context: ToolContext): void => {
    drawing = false;
    points = [];
    draftId = null;
    startMarkerState = 'none';
    context.overlay.setActiveFeature(null);
    context.overlay.setCursorOverlay([]);
    setMapCursor(context.map, 'crosshair');
  };

  const finishStroke = (context: ToolContext, releasePoint: ScreenPoint | null): void => {
    if (!drawing) return;
    drawing = false;

    const startPoint = points[0];
    const startScreen = startPoint ? projectPoint(context.map, startPoint) : null;
    const canClose =
      points.length >= 3 &&
      startScreen !== null &&
      releasePoint !== null &&
      distancePx(releasePoint, startScreen) <= CLOSE_RADIUS_PX;

    if (canClose) {
      const id = draftId ?? allocateFeatureId(context.store);
      context.store.addFeatures([createStyledFeature(id, polygonGeometry(points))]);
    } else if (points.length >= 2) {
      const id = draftId ?? allocateFeatureId(context.store);
      context.store.addFeatures([createStyledFeature(id, lineGeometry(points))]);
    } else {
      // Tiny/accidental click: discard the stroke instead of saving an invalid feature.
      context.notify('Freehand stroke was too short to save.', 'info');
    }
    resetStroke(context);
  };

  const handleWindowMouseUp = (event: MouseEvent): void => {
    const context = activeContext;
    if (!context || !drawing || event.button !== 0) return;
    // Fallback for strokes released outside the map canvas, where MapLibre's mouseup never fires.
    const rect = context.map.getCanvas().getBoundingClientRect();
    finishStroke(context, { x: event.clientX - rect.left, y: event.clientY - rect.top });
  };

  return {
    definition: {
      id: 'freehand',
      label: 'Freehand Draw',
      description:
        'Drag to draw. Release near the start to close a polygon; release elsewhere to save a line.',
      icon: 'freehand',
      shortcut: 'F',
      available: true,
    },

    onActivate(context) {
      activeContext = context;
      drawing = false;
      points = [];
      draftId = null;
      startMarkerState = 'none';
      context.overlay.setActiveFeature(null);
      context.overlay.setCursorOverlay([]);
      setMapCursor(context.map, 'crosshair');
      // Dragging draws the stroke instead of panning; double-click zoom is noise while drawing.
      restoreDragPan = context.map.dragPan.isEnabled();
      if (restoreDragPan) context.map.dragPan.disable();
      restoreDoubleClickZoom = context.map.doubleClickZoom.isEnabled();
      if (restoreDoubleClickZoom) context.map.doubleClickZoom.disable();
      window.addEventListener('mouseup', handleWindowMouseUp);
    },

    onDeactivate(context) {
      window.removeEventListener('mouseup', handleWindowMouseUp);
      activeContext = null;
      resetStroke(context);
      if (restoreDragPan) {
        context.map.dragPan.enable();
        restoreDragPan = false;
      }
      if (restoreDoubleClickZoom) {
        context.map.doubleClickZoom.enable();
        restoreDoubleClickZoom = false;
      }
      setMapCursor(context.map, '');
    },

    onMouseDown(event, context) {
      if (event.originalEvent.button !== 0) return;
      if (drawing) finishStroke(context, null);
      points = [eventLngLat(event)];
      draftId = allocateFeatureId(context.store);
      drawing = true;
      startMarkerState = 'none';
      context.overlay.setActiveFeature(null);
      syncStartMarker(context, false);
    },

    onMouseMove(event, context) {
      if (!drawing) return;
      if ((event.originalEvent.buttons & 1) === 0) {
        // Left button was already released (outside the canvas), so finish gracefully.
        finishStroke(context, screenPointOf(event));
        return;
      }
      const cursor = screenPointOf(event);
      const last = points[points.length - 1];
      if (!last) return;
      if (distancePx(cursor, projectPoint(context.map, last)) >= MIN_STEP_PX) {
        points.push(eventLngLat(event));
        updateActiveFeature(context);
      }
      syncStartMarker(context, isNearStart(context, cursor));
    },

    onMouseUp(event, context) {
      if (!drawing || event.originalEvent.button !== 0) return;
      finishStroke(context, screenPointOf(event));
    },

    cancelInProgress(context) {
      if (!drawing && points.length === 0) return false;
      resetStroke(context);
      return true;
    },
  };
}

export const freehandTool: Tool = createFreehandTool();
