import { ALL_FEATURE_HIT_LAYERS } from '../map/featureLayerIds';
import { findFeatureAtWithPriority, findFeaturesAtPriority, nextCyclicFeature } from './toolUtils';
import type { Tool, ToolContext } from './types';
import type { ScreenPoint } from './toolUtils';

const CLICK_TOLERANCE_PX = 4;
const FEATURE_HIT_PX = 8;

let downPoint: ScreenPoint | null = null;
let activeContext: ToolContext | null = null;
let altPressActive = false;
let dragPanDisabledByTool = false;
let windowMouseUpAttached = false;

function isAltCyclePress(event: { originalEvent: MouseEvent }): boolean {
  const original = event.originalEvent;
  return original.altKey && !original.ctrlKey && !original.metaKey;
}

function disableDragPan(context: ToolContext): void {
  if (dragPanDisabledByTool) return;
  if (context.map.dragPan.isEnabled()) {
    context.map.dragPan.disable();
    dragPanDisabledByTool = true;
  }
}

function restoreDragPan(context: ToolContext | null): void {
  if (!dragPanDisabledByTool) return;
  dragPanDisabledByTool = false;
  context?.map.dragPan.enable();
}

function handleWindowMouseUp(event: MouseEvent): void {
  if (event.button !== 0) return;
  // Released outside the map canvas (or after map mouseup): restore pan suppression and drop the press.
  altPressActive = false;
  downPoint = null;
  detachWindowMouseUp();
  restoreDragPan(activeContext);
}

function attachWindowMouseUp(): void {
  if (windowMouseUpAttached) return;
  window.addEventListener('mouseup', handleWindowMouseUp);
  windowMouseUpAttached = true;
}

function detachWindowMouseUp(): void {
  if (!windowMouseUpAttached) return;
  window.removeEventListener('mouseup', handleWindowMouseUp);
  windowMouseUpAttached = false;
}

/** End the Alt press (restoring drag-pan) without changing the selection. */
function endAltPress(context: ToolContext | null): void {
  altPressActive = false;
  downPoint = null;
  detachWindowMouseUp();
  restoreDragPan(context);
}

function selectAt(context: ToolContext, point: ScreenPoint, cycleOverlaps: boolean): void {
  const features = context.store.getState().features;
  if (cycleOverlaps) {
    const ordered = findFeaturesAtPriority(
      context.map,
      features,
      point,
      FEATURE_HIT_PX,
      ALL_FEATURE_HIT_LAYERS,
    );
    // Alt+click on empty space is a no-op: never clear the selection.
    if (ordered.length === 0) return;
    const currentId = context.store.getState().selectedFeatureId;
    const next = nextCyclicFeature(ordered, currentId) ?? ordered[0];
    context.overlay.setMultiSelection([]);
    if (next) {
      context.store.setSelectedFeatureId(next.properties.id);
      context.overlay.setActiveFeature(next);
      if (ordered.length > 1) {
        const position = ordered.indexOf(next) + 1;
        context.notify(`Overlapping feature ${position} of ${ordered.length}.`, 'info');
      }
    }
    return;
  }
  const feature = findFeatureAtWithPriority(
    context.map,
    features,
    point,
    FEATURE_HIT_PX,
    ALL_FEATURE_HIT_LAYERS,
  );
  context.overlay.setMultiSelection([]);
  if (feature) {
    context.store.setSelectedFeatureId(feature.properties.id);
    context.overlay.setActiveFeature(feature);
  } else {
    context.store.setSelectedFeatureId(null);
    context.overlay.setActiveFeature(null);
  }
}

export const panTool: Tool = {
  definition: {
    id: 'pan',
    label: 'Pan & Select',
    description:
      'Drag to move the map. Click an object to select it. Alt+click cycles overlapping objects. Scroll to zoom.',
    icon: 'hand',
    shortcut: 'V',
    available: true,
  },

  onActivate(context) {
    const { map, overlay } = context;
    activeContext = context;
    downPoint = null;
    endAltPress(context);
    overlay.setMultiSelection([]);
    map.getCanvas().style.cursor = 'grab';
  },

  onDeactivate(context) {
    activeContext = null;
    endAltPress(context);
    context.map.getCanvas().style.cursor = '';
  },

  onMouseDown(event, context) {
    if (event.originalEvent.button !== 0) {
      downPoint = null;
      return;
    }
    if (altPressActive) endAltPress(context);
    downPoint = { x: event.point.x, y: event.point.y };
    if (isAltCyclePress(event)) {
      // Alt-only press suppresses pan/drag for the whole press (Ctrl/Cmd+Alt and AltGr do not).
      altPressActive = true;
      disableDragPan(context);
      attachWindowMouseUp();
    }
  },

  onMouseMove(event, context) {
    if (altPressActive && (event.originalEvent.buttons & 1) === 0) {
      // Missed release (e.g. outside the canvas): restore pan suppression instead of sticking.
      endAltPress(context);
    }
  },

  onMouseUp(event, context) {
    if (event.originalEvent.button !== 0) return;
    const wasAltPress = altPressActive;
    const start = downPoint;
    if (wasAltPress) endAltPress(context);
    if (!start) return;
    const point: ScreenPoint = { x: event.point.x, y: event.point.y };
    // Alt-press jitter (or any >4px movement) neither selects/deselects nor cycles.
    if (Math.hypot(point.x - start.x, point.y - start.y) > CLICK_TOLERANCE_PX) return;
    const original = event.originalEvent;
    const cycleOverlaps =
      wasAltPress || (original.altKey && !original.ctrlKey && !original.metaKey);
    selectAt(context, point, cycleOverlaps);
  },
};
