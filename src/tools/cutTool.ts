import type { LineString } from 'geojson';
import {
  computeBounds,
  geometriesIntersect,
  splitGeometriesByCutLine,
  type Bounds,
} from '../services/geometryOps';
import type { EditorFeature, EditorGeometry } from '../store/mapStore';
import type { OverlayFeature, Tool, ToolContext } from './types';
import {
  allocateFeatureId,
  distancePx,
  eventLngLat,
  lineGeometry,
  previewLineFeature,
  projectPoint,
  screenPointOf,
  setMapCursor,
  vertexFeature,
  type LngLatTuple,
  type ScreenPoint,
} from './toolUtils';
import { queryFeaturesByBounds } from './spatialIndex';

const IGNORE_AFTER_CLOSE_MS = 450;
const DUPLICATE_POINT_PX = 1;

interface CursorSnapshot {
  point: ScreenPoint;
  lngLat: LngLatTuple;
}

export function createCutTool(): Tool {
  let points: LngLatTuple[] = [];
  let lastCursor: CursorSnapshot | null = null;
  let suppressClicksUntil = 0;
  let suppressClickPoint: ScreenPoint | null = null;
  let restoreDoubleClickZoom = false;
  let splitting = false;
  let generation = 0;

  const shouldSuppressClick = (point: ScreenPoint): boolean => {
    if (performance.now() >= suppressClicksUntil || suppressClickPoint === null) return false;
    return distancePx(point, suppressClickPoint) <= 15;
  };

  const renderOverlay = (context: ToolContext, cursor: CursorSnapshot | null): void => {
    if (points.length === 0) {
      context.overlay.setCursorOverlay([]);
      setMapCursor(context.map, 'crosshair');
      return;
    }
    const features: OverlayFeature[] = [];
    for (let i = 0; i < points.length; i += 1) {
      const point = points[i];
      if (!point) continue;
      features.push(vertexFeature(point, { first: i === 0 }));
    }
    // Persistent placed cut polyline (dashed preview style, same as the cursor segment).
    if (points.length >= 2) {
      features.push({
        type: 'Feature',
        geometry: lineGeometry(points),
        properties: { kind: 'preview', color: '#2563eb', width: 2 },
      });
    }
    const lastPoint = points[points.length - 1];
    if (lastPoint && cursor) {
      const lastScreen = projectPoint(context.map, lastPoint);
      if (distancePx(lastScreen, cursor.point) > 0.5) {
        features.push(previewLineFeature(lastPoint, cursor.lngLat));
      }
    }
    context.overlay.setCursorOverlay(features);
    setMapCursor(context.map, 'crosshair');
  };

  const clearDraft = (context: ToolContext): void => {
    points = [];
    lastCursor = null;
    context.overlay.setCursorOverlay([]);
    setMapCursor(context.map, 'crosshair');
  };

  const cancelCut = (context: ToolContext): void => {
    if (points.length > 0) context.notify('Cut cancelled.', 'info');
    clearDraft(context);
  };

  const finishCut = async (context: ToolContext): Promise<void> => {
    if (splitting) return;
    if (points.length < 2) {
      context.notify('At least 2 points are required for a cut line.', 'error');
      return;
    }
    const first = points[0];
    const hasDistinct = first
      ? points.some((point) => point[0] !== first[0] || point[1] !== first[1])
      : false;
    if (!hasDistinct) {
      context.notify('Cut line cannot have zero length.', 'error');
      return;
    }

    const cutLine: LineString = lineGeometry(points);
    const cutBounds: Bounds | null = computeBounds([cutLine]);
    if (!cutBounds) {
      context.notify('Failed to build the cut line.', 'error');
      return;
    }

    splitting = true;
    const generationAtStart = ++generation;
    try {
      const initialFeatures = context.store.getState().features;
      const candidates = queryFeaturesByBounds(initialFeatures, cutBounds).filter((feature) => {
        try {
          return geometriesIntersect(feature.geometry, cutLine);
        } catch {
          return false;
        }
      });
      if (candidates.length === 0) {
        clearDraft(context);
        context.notify('Nothing was cut', 'info');
        return;
      }

      const splitResults = await splitGeometriesByCutLine(
        candidates.map((feature) => feature.geometry),
        cutLine,
      );
      if (generationAtStart !== generation) return;
      const candidateById = new Map<string, { geometry: EditorGeometry; pieces: EditorGeometry[] }>();
      candidates.forEach((feature, index) => {
        candidateById.set(feature.properties.id, {
          geometry: feature.geometry,
          pieces: splitResults[index] ?? [feature.geometry],
        });
      });

      // Commit against the latest store state; features that changed or vanished while
      // Mapshaper was running are skipped instead of being overwritten.
      const latest = context.store.getState();
      const usedIds = new Set(latest.features.map((feature) => feature.properties.id));
      let splitCount = 0;
      let partsCount = 0;
      const next: EditorFeature[] = [];

      for (const feature of latest.features) {
        const info = candidateById.get(feature.properties.id);
        if (!info || feature.geometry !== info.geometry) {
          next.push(feature);
          continue;
        }
        if (info.pieces.length <= 1) {
          next.push(feature);
          continue;
        }
        splitCount += 1;
        partsCount += info.pieces.length;
        for (const piece of info.pieces) {
          let newId = allocateFeatureId(context.store);
          while (usedIds.has(newId)) newId = allocateFeatureId(context.store);
          usedIds.add(newId);
          next.push({
            type: 'Feature',
            id: newId,
            geometry: piece,
            properties: { ...feature.properties, id: newId },
          });
        }
      }

      if (splitCount > 0) {
        context.store.setFeatures(next);
        context.notify(`Split objects: ${splitCount}, parts: ${partsCount}`, 'success');
      } else {
        context.notify('Nothing was cut', 'info');
      }
      clearDraft(context);
    } catch {
      if (generationAtStart !== generation) return;
      context.notify('Failed to split objects.', 'error');
      clearDraft(context);
    } finally {
      if (generationAtStart === generation) splitting = false;
    }
  };

  return {
    definition: {
      id: 'cut',
      label: 'Cut / Split',
      description:
        'Draw a cut line across polygons or lines to split them. Enter or double-click finishes; Esc cancels.',
      icon: 'scissors',
      shortcut: 'C',
      available: true,
    },

    onActivate(context) {
      points = [];
      lastCursor = null;
      suppressClicksUntil = 0;
      suppressClickPoint = null;
      context.store.setSelectedFeatureId(null);
      context.overlay.setMultiSelection([]);
      context.overlay.setActiveFeature(null);
      context.overlay.setCursorOverlay([]);
      setMapCursor(context.map, 'crosshair');
      // Double-click finishes the cut line, so disable MapLibre's double-click zoom while active.
      restoreDoubleClickZoom = context.map.doubleClickZoom.isEnabled();
      if (restoreDoubleClickZoom) context.map.doubleClickZoom.disable();
    },

    onDeactivate(context) {
      generation += 1;
      splitting = false;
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
        context.overlay.setCursorOverlay([]);
        setMapCursor(context.map, 'crosshair');
        return;
      }
      renderOverlay(context, cursor);
    },

    onClick(event, context) {
      if (event.originalEvent.button !== 0) return;
      if (splitting) return;
      const cursor = { point: screenPointOf(event), lngLat: eventLngLat(event) };
      if (shouldSuppressClick(cursor.point)) return;
      lastCursor = cursor;
      const lastPoint = points[points.length - 1];
      if (lastPoint) {
        const lastScreen = projectPoint(context.map, lastPoint);
        if (distancePx(lastScreen, cursor.point) <= DUPLICATE_POINT_PX) {
          renderOverlay(context, cursor);
          return;
        }
      }
      points.push(cursor.lngLat);
      renderOverlay(context, cursor);
    },

    onDblClick(event, context) {
      if (event.originalEvent.button !== 0) return;
      if (splitting) return;
      const point = screenPointOf(event);
      if (shouldSuppressClick(point)) return;
      void finishCut(context);
      suppressClicksUntil = performance.now() + IGNORE_AFTER_CLOSE_MS;
      suppressClickPoint = point;
    },

    onKeyDown(event, context) {
      if (event.ctrlKey || event.metaKey || event.altKey) return false;
      if (event.key === 'Enter') {
        if (splitting) return true;
        void finishCut(context);
        return true;
      }
      if (event.key === 'Escape') {
        if (splitting) return true;
        if (points.length === 0) return false;
        cancelCut(context);
        return true;
      }
      if (event.key === 'Backspace') {
        if (splitting) return false;
        if (points.length === 0) return false;
        points.pop();
        if (points.length === 0) {
          clearDraft(context);
          return true;
        }
        renderOverlay(context, lastCursor);
        return true;
      }
      return false;
    },

    cancelInProgress(context) {
      if (points.length === 0 && !splitting) return false;
      generation += 1;
      splitting = false;
      clearDraft(context);
      return true;
    },
  };
}

export const cutTool: Tool = createCutTool();
