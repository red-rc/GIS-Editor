import { STATIC_FEATURE_HIT_LAYERS } from '../map/featureLayerIds';
import type { Tool, ToolContext } from './types';
import { findFeatureAtWithPriority, hoverOutlineFeature, screenPointOf, setMapCursor } from './toolUtils';

const HIT_TOLERANCE_PX = 8;

export function createEraserTool(): Tool {
  let hoveredId: string | null = null;
  let restoreDoubleClickZoom = false;

  const clearHover = (context: ToolContext): void => {
    hoveredId = null;
    context.overlay.setCursorOverlay([]);
    setMapCursor(context.map, 'crosshair');
  };

  return {
    definition: {
      id: 'eraser',
      label: 'Eraser',
      description: 'Hover a polygon or line to highlight it, then click to delete the whole feature.',
      icon: 'eraser',
      shortcut: 'X',
      available: true,
    },

    onActivate(context) {
      hoveredId = null;
      context.overlay.setCursorOverlay([]);
      setMapCursor(context.map, 'crosshair');
      restoreDoubleClickZoom = context.map.doubleClickZoom.isEnabled();
      if (restoreDoubleClickZoom) context.map.doubleClickZoom.disable();
    },

    onDeactivate(context) {
      clearHover(context);
      if (restoreDoubleClickZoom) {
        context.map.doubleClickZoom.enable();
        restoreDoubleClickZoom = false;
      }
      setMapCursor(context.map, '');
    },

    onMouseMove(event, context) {
      const feature = findFeatureAtWithPriority(
        context.map,
        context.store.getState().features,
        screenPointOf(event),
        HIT_TOLERANCE_PX,
        STATIC_FEATURE_HIT_LAYERS,
      );
      const nextId = feature?.properties.id ?? null;
      if (nextId === hoveredId) return;
      hoveredId = nextId;
      if (feature) {
        // Hover outline goes through cursor-overlay; static-features is never touched on move.
        context.overlay.setCursorOverlay([hoverOutlineFeature(feature)]);
        setMapCursor(context.map, 'pointer');
      } else {
        context.overlay.setCursorOverlay([]);
        setMapCursor(context.map, 'crosshair');
      }
    },

    onClick(event, context) {
      if (event.originalEvent.button !== 0) return;
      const feature = findFeatureAtWithPriority(
        context.map,
        context.store.getState().features,
        screenPointOf(event),
        HIT_TOLERANCE_PX,
        STATIC_FEATURE_HIT_LAYERS,
      );
      if (!feature) return;
      const id = feature.properties.id;
      const remaining = context.store.getState().features.filter((candidate) => candidate.properties.id !== id);
      context.store.setFeatures(remaining);
      hoveredId = null;
      context.overlay.setCursorOverlay([]);
      setMapCursor(context.map, 'crosshair');
      context.notify('Feature deleted.', 'success');
    },
  };
}

export const eraserTool: Tool = createEraserTool();
