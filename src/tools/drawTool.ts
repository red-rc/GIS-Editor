import type { Map as MapLibreMap } from 'maplibre-gl';
import { findNearestVertexFeature } from './spatialIndex';
import type { OverlayFeature, Tool, ToolContext } from './types';
import {
  SNAP_RADIUS_PX,
  allocateFeatureId,
  buildVertexAnchorSeed,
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

/** Collect up to `limit` distinct [lng, lat] tuples, starting with `initial`. */
function collectDistinctCoords(
  points: readonly LngLatTuple[],
  start: number,
  limit: number,
  initial: readonly LngLatTuple[] = [],
): LngLatTuple[] {
  const found: LngLatTuple[] = [];
  const add = (point: LngLatTuple): void => {
    if (found.length >= limit) return;
    for (const existing of found) {
      if (existing[0] === point[0] && existing[1] === point[1]) return;
    }
    found.push(point);
  };
  for (const point of initial) add(point);
  for (let i = start; i < points.length && found.length < limit; i += 1) {
    const point = points[i];
    if (point) add(point);
  }
  return found;
}

export function createDrawTool(): Tool {
  let points: LngLatTuple[] = [];
  let draftId: string | null = null;
  /** Source line being continued as a same-feature update (null for brand-new drafts). */
  let continuationSourceId: string | null = null;
  /** Seeded vertex count; Backspace floor and no-new-points finish detection. */
  let continuationBaseCount = 0;
  /** Up to 3 distinct coordinates sampled from the seed once, so closure gating stays O(1). */
  let seedDistinctCoords: LngLatTuple[] = [];
  let lastCursor: CursorSnapshot | null = null;
  let hoverAnchorKey: string | null = null;
  let suppressClicksUntil = 0;
  let suppressClickPoint: ScreenPoint | null = null;
  let restoreDoubleClickZoom = false;

  const isContinuation = (): boolean => continuationSourceId !== null && continuationBaseCount > 1;

  /**
   * Snap scan over draft vertices. Continuation drafts only inspect the closure target
   * (index 0), the current tip and newly added vertices, so huge seeded lines stay O(1)
   * per mousemove. Normal and anchored-new drafts scan every draft vertex as before.
   */
  const findSnapIndex = (map: MapLibreMap, cursor: ScreenPoint): number | null => {
    let bestIndex: number | null = null;
    let bestDistance = Number.POSITIVE_INFINITY;
    const consider = (index: number): void => {
      const point = points[index];
      if (!point) return;
      const distance = distancePx(cursor, projectPoint(map, point));
      if (distance <= SNAP_RADIUS_PX && distance < bestDistance) {
        bestDistance = distance;
        bestIndex = index;
      }
    };
    if (!isContinuation()) {
      for (let i = 0; i < points.length; i += 1) consider(i);
      return bestIndex;
    }
    consider(0);
    if (points.length <= continuationBaseCount) {
      consider(points.length - 1);
    } else {
      for (let i = continuationBaseCount; i < points.length; i += 1) consider(i);
    }
    return bestIndex;
  };

  /** Vertex handle indices: all draft points, or first/tip/new points for continuations. */
  const overlayVertexIndices = (): number[] => {
    const length = points.length;
    if (length === 0) return [];
    if (!isContinuation()) {
      const all: number[] = [];
      for (let i = 0; i < length; i += 1) all.push(i);
      return all;
    }
    const indices: number[] = [0];
    if (length <= continuationBaseCount) {
      const tip = length - 1;
      if (tip !== 0) indices.push(tip);
    } else {
      for (let i = continuationBaseCount; i < length; i += 1) indices.push(i);
    }
    return indices;
  };

  /** True when the draft has at least 3 distinct coordinates (bounded for continuations). */
  const hasThreeDistinctCoords = (): boolean => {
    if (seedDistinctCoords.length >= 3) return true;
    const found = collectDistinctCoords(points, continuationBaseCount, 3, seedDistinctCoords);
    return found.length >= 3;
  };

  const shouldSuppressClick = (point: ScreenPoint): boolean => {
    if (performance.now() >= suppressClicksUntil || suppressClickPoint === null) return false;
    return distancePx(point, suppressClickPoint) <= SNAP_RADIUS_PX;
  };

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

  const renderOverlay = (context: ToolContext, cursor: CursorSnapshot): void => {
    if (points.length === 0) {
      context.overlay.setCursorOverlay([]);
      setMapCursor(context.map, 'crosshair');
      return;
    }

    const index = findSnapIndex(context.map, cursor.point);
    const features: OverlayFeature[] = [];

    for (const i of overlayVertexIndices()) {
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
    const closable = index === 0 && points.length >= 3 && hasThreeDistinctCoords();
    setMapCursor(context.map, closable ? 'pointer' : 'crosshair');
  };

  const clearDraft = (context: ToolContext): void => {
    points = [];
    draftId = null;
    continuationSourceId = null;
    continuationBaseCount = 0;
    seedDistinctCoords = [];
    lastCursor = null;
    hoverAnchorKey = null;
    context.overlay.setActiveFeature(null);
    context.overlay.setCursorOverlay([]);
    setMapCursor(context.map, 'crosshair');
  };

  const updateIdleAnchorHover = (context: ToolContext, cursor: CursorSnapshot): void => {
    const anchor = findNearestVertexFeature(
      context.map,
      context.store.getState().features,
      cursor.point,
      SNAP_RADIUS_PX,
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

  /** Clear the draft and immediately re-evaluate the idle anchor highlight at the last cursor. */
  const clearDraftAndRefreshAnchor = (context: ToolContext, cursor: CursorSnapshot | null): void => {
    clearDraft(context);
    if (cursor) updateIdleAnchorHover(context, cursor);
  };

  /** Replace the source line with a closed polygon in place (same id/style/order, one commit). */
  const commitClose = (context: ToolContext, cursor: CursorSnapshot): void => {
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
    clearDraft(context);
    suppressClicksUntil = performance.now() + IGNORE_AFTER_CLOSE_MS;
    suppressClickPoint = cursor.point;
    // The cursor is often already on a corner of the feature just finished; highlight it now.
    updateIdleAnchorHover(context, cursor);
  };

  const finishLine = (context: ToolContext): void => {
    const cursor = lastCursor;
    if (points.length === 0) {
      context.notify('A line needs at least 2 vertices.', 'info');
      clearDraftAndRefreshAnchor(context, cursor);
      return;
    }
    // Seeded drafts with zero new vertices (continued line or anchored new draft) are
    // dropped silently: Enter/Esc/double-click must not commit an unchanged geometry.
    if (points.length <= continuationBaseCount) {
      clearDraftAndRefreshAnchor(context, cursor);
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
      clearDraftAndRefreshAnchor(context, cursor);
      return;
    }
    if (points.length < 2) {
      context.notify('A line needs at least 2 vertices.', 'info');
      clearDraftAndRefreshAnchor(context, cursor);
      return;
    }
    const id = draftId ?? allocateFeatureId(context.store);
    const feature = createStyledFeature(id, lineGeometry(points));
    context.store.addFeatures([feature]);
    clearDraftAndRefreshAnchor(context, cursor);
  };

  return {
    definition: {
      id: 'draw',
      label: 'Draw Polygon / Line',
      description:
        'Click to add vertices, or click an existing vertex to continue from it. Click the first vertex to close a polygon; Enter, Esc, or double-click finishes a line.',
      icon: 'polygon',
      shortcut: 'P',
      available: true,
    },

    onActivate(context) {
      points = [];
      draftId = null;
      continuationSourceId = null;
      continuationBaseCount = 0;
      seedDistinctCoords = [];
      lastCursor = null;
      hoverAnchorKey = null;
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
        updateIdleAnchorHover(context, cursor);
        return;
      }
      renderOverlay(context, cursor);
    },

    onClick(event, context) {
      if (event.originalEvent.button !== 0) return;

      const cursor = { point: screenPointOf(event), lngLat: eventLngLat(event) };
      if (shouldSuppressClick(cursor.point)) {
        // Suppression only dedupes a trailing dblclick (handled in onDblClick). A genuine
        // click on the newly highlighted anchor vertex must start the next draft right away.
        const anchorReady =
          points.length === 0 &&
          findNearestVertexFeature(
            context.map,
            context.store.getState().features,
            cursor.point,
            SNAP_RADIUS_PX,
          ) !== null;
        if (!anchorReady) return;
        suppressClicksUntil = 0;
        suppressClickPoint = null;
      }
      lastCursor = cursor;

      if (points.length === 0) {
        const anchor = findNearestVertexFeature(
          context.map,
          context.store.getState().features,
          cursor.point,
          SNAP_RADIUS_PX,
        );
        if (anchor) {
          const source = context.store
            .getState()
            .features.find((feature) => feature.properties.id === anchor.featureId);
          if (source) {
            const seed = buildVertexAnchorSeed(source, anchor.coordinate);
            points = seed.points;
            continuationBaseCount = seed.points.length;
            seedDistinctCoords = collectDistinctCoords(seed.points, 0, 3);
            continuationSourceId = seed.mode === 'continue' ? source.properties.id : null;
            draftId = seed.mode === 'continue' ? null : allocateFeatureId(context.store);
            hoverAnchorKey = null;
            updateActiveFeature(context);
            renderOverlay(context, cursor);
            return;
          }
        }
      }

      const index = findSnapIndex(context.map, cursor.point);

      if (index !== null) {
        // First seeded/placed vertex is the closure target; it must also have 3 distinct coordinates.
        if (index === 0) {
          if (points.length < 3 || !hasThreeDistinctCoords()) {
            context.notify('A polygon needs at least 3 vertices.', 'info');
            return;
          }
          commitClose(context, cursor);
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
      const cursor = { point: screenPointOf(event), lngLat: eventLngLat(event) };
      if (shouldSuppressClick(cursor.point)) return;
      lastCursor = cursor;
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
        // Seeded vertices form the floor: Backspace never removes them.
        if (points.length <= continuationBaseCount) return true;
        points.pop();
        if (points.length === 0) {
          clearDraftAndRefreshAnchor(context, lastCursor);
          return true;
        }
        updateActiveFeature(context);
        if (lastCursor) {
          renderOverlay(context, lastCursor);
        } else {
          context.overlay.setCursorOverlay(
            overlayVertexIndices().map((index) => vertexFeature(points[index] ?? [0, 0], { first: index === 0 })),
          );
          setMapCursor(context.map, 'crosshair');
        }
        return true;
      }
      return false;
    },

    cancelInProgress(context) {
      if (points.length === 0) return false;
      clearDraftAndRefreshAnchor(context, lastCursor);
      return true;
    },
  };
}

export const drawTool: Tool = createDrawTool();
