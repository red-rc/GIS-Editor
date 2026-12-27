import { findNearestVertexFeature } from './spatialIndex';
import type { Tool, ToolContext } from './types';
import {
  allocateFeatureId,
  buildVertexAnchorSeed,
  countDistinctCoords,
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
  /** Source line being continued as a same-feature update (null for brand-new strokes). */
  let continuationSourceId: string | null = null;
  /** Seeded vertex count; Backspace-less drafts treat it as the no-new-points floor. */
  let continuationBaseCount = 0;
  let startMarkerState: StartMarkerState = 'none';
  let hoverAnchorKey: string | null = null;
  let lastCursorScreen: ScreenPoint | null = null;
  let restoreDragPan = false;
  let restoreDoubleClickZoom = false;
  let activeContext: ToolContext | null = null;

  const updateActiveFeature = (context: ToolContext): void => {
    if (points.length < 2) {
      context.overlay.setActiveFeature(null);
      return;
    }
    if (continuationSourceId !== null) {
      const source = context.store
        .getState()
        .features.find((feature) => feature.properties.id === continuationSourceId);
      context.overlay.setActiveFeature(
        source ? { ...source, geometry: lineGeometry(points) } : null,
      );
      return;
    }
    if (draftId === null) {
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
    continuationSourceId = null;
    continuationBaseCount = 0;
    startMarkerState = 'none';
    hoverAnchorKey = null;
    context.overlay.setActiveFeature(null);
    context.overlay.setCursorOverlay([]);
    setMapCursor(context.map, 'crosshair');
  };

  const updateIdleAnchorHover = (context: ToolContext, cursor: ScreenPoint): void => {
    const anchor = findNearestVertexFeature(
      context.map,
      context.store.getState().features,
      cursor,
      CLOSE_RADIUS_PX,
    );
    const key = anchor ? `${anchor.featureId}|${anchor.coordinate[0]}|${anchor.coordinate[1]}` : null;
    if (key === hoverAnchorKey) return;
    hoverAnchorKey = key;
    if (anchor) {
      context.overlay.setCursorOverlay([vertexFeature(anchor.coordinate, { snapped: true, first: true })]);
      setMapCursor(context.map, 'pointer');
    } else {
      context.overlay.setCursorOverlay([]);
      setMapCursor(context.map, 'crosshair');
    }
  };

  /** Reset the stroke state and immediately re-evaluate the idle anchor highlight at the cursor. */
  const resetStrokeAndRefreshAnchor = (context: ToolContext, cursor: ScreenPoint | null): void => {
    resetStroke(context);
    if (cursor) updateIdleAnchorHover(context, cursor);
  };

  const finishStroke = (context: ToolContext, releasePoint: ScreenPoint | null): void => {
    if (!drawing) return;
    drawing = false;
    const cursorForHover = releasePoint ?? lastCursorScreen;
    lastCursorScreen = cursorForHover;

    // No new points were added after starting on an existing vertex: discard silently.
    if (points.length <= continuationBaseCount) {
      resetStrokeAndRefreshAnchor(context, cursorForHover);
      return;
    }

    const startPoint = points[0];
    const startScreen = startPoint ? projectPoint(context.map, startPoint) : null;
    const canClose =
      startScreen !== null &&
      releasePoint !== null &&
      distancePx(releasePoint, startScreen) <= CLOSE_RADIUS_PX &&
      countDistinctCoords(points) >= 3;

    if (canClose) {
      const geometry = polygonGeometry(points);
      if (continuationSourceId !== null) {
        const features = context.store.getState().features;
        const source = features.find((feature) => feature.properties.id === continuationSourceId);
        if (source) {
          const next = features.map((feature) =>
            feature === source ? { ...feature, geometry } : feature,
          );
          context.store.setFeatures(next);
        }
      } else {
        const id = draftId ?? allocateFeatureId(context.store);
        context.store.addFeatures([createStyledFeature(id, geometry)]);
      }
      resetStrokeAndRefreshAnchor(context, cursorForHover);
      return;
    }

    if (continuationSourceId !== null) {
      const features = context.store.getState().features;
      const source = features.find((feature) => feature.properties.id === continuationSourceId);
      if (source) {
        const geometry = lineGeometry(points);
        const next = features.map((feature) =>
          feature === source ? { ...feature, geometry } : feature,
        );
        context.store.setFeatures(next);
      }
      resetStrokeAndRefreshAnchor(context, cursorForHover);
      return;
    }

    if (points.length >= 2) {
      const id = draftId ?? allocateFeatureId(context.store);
      context.store.addFeatures([createStyledFeature(id, lineGeometry(points))]);
    } else {
      // Tiny/accidental click: discard the stroke instead of saving an invalid feature.
      context.notify('Freehand stroke was too short to save.', 'info');
    }
    resetStrokeAndRefreshAnchor(context, cursorForHover);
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
        'Drag to draw, or start dragging on an existing vertex to continue from it. Release near the start to close a polygon; release elsewhere to save a line.',
      icon: 'freehand',
      shortcut: 'F',
      available: true,
    },

    onActivate(context) {
      activeContext = context;
      drawing = false;
      points = [];
      draftId = null;
      continuationSourceId = null;
      continuationBaseCount = 0;
      startMarkerState = 'none';
      hoverAnchorKey = null;
      lastCursorScreen = null;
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
      lastCursorScreen = null;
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
      const cursor = screenPointOf(event);
      lastCursorScreen = cursor;
      points = [];
      draftId = null;
      continuationSourceId = null;
      continuationBaseCount = 0;
      hoverAnchorKey = null;

      const anchor = findNearestVertexFeature(
        context.map,
        context.store.getState().features,
        cursor,
        CLOSE_RADIUS_PX,
      );
      if (anchor) {
        const source = context.store
          .getState()
          .features.find((feature) => feature.properties.id === anchor.featureId);
        if (source) {
          const seed = buildVertexAnchorSeed(source, anchor.coordinate);
          points = seed.points;
          continuationBaseCount = seed.points.length;
          if (seed.mode === 'continue') {
            continuationSourceId = source.properties.id;
          } else {
            draftId = allocateFeatureId(context.store);
          }
        }
      }

      if (points.length === 0) {
        points = [eventLngLat(event)];
        draftId = allocateFeatureId(context.store);
      }
      drawing = true;
      startMarkerState = 'none';
      context.overlay.setActiveFeature(null);
      syncStartMarker(context, false);
    },

    onMouseMove(event, context) {
      const cursor = screenPointOf(event);
      lastCursorScreen = cursor;
      if (!drawing) {
        updateIdleAnchorHover(context, cursor);
        return;
      }
      if ((event.originalEvent.buttons & 1) === 0) {
        // Left button was already released (outside the canvas), so finish gracefully.
        finishStroke(context, cursor);
        return;
      }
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
      resetStrokeAndRefreshAnchor(context, lastCursorScreen);
      return true;
    },
  };
}

export const freehandTool: Tool = createFreehandTool();
