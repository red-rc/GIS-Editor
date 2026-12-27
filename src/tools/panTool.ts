import { ALL_FEATURE_HIT_LAYERS } from '../map/featureLayerIds';
import { findFeatureAt } from './toolUtils';
import type { Tool, ToolContext } from './types';
import type { ScreenPoint } from './toolUtils';

const CLICK_TOLERANCE_PX = 4;
const FEATURE_HIT_PX = 8;

let downPoint: ScreenPoint | null = null;

function selectAt(context: ToolContext, point: ScreenPoint): void {
  const feature = findFeatureAt(
    context.map,
    context.store.getState().features,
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
    description: 'Drag to move the map. Click an object to select it. Scroll to zoom.',
    icon: 'hand',
    shortcut: 'V',
    available: true,
  },

  onActivate({ map, overlay }) {
    downPoint = null;
    overlay.setMultiSelection([]);
    map.getCanvas().style.cursor = 'grab';
  },

  onDeactivate({ map }) {
    downPoint = null;
    map.getCanvas().style.cursor = '';
  },

  onMouseDown(event) {
    if (event.originalEvent.button !== 0) {
      downPoint = null;
      return;
    }
    downPoint = { x: event.point.x, y: event.point.y };
  },

  onMouseUp(event, context) {
    if (event.originalEvent.button !== 0 || !downPoint) return;
    const start = downPoint;
    downPoint = null;
    const point: ScreenPoint = { x: event.point.x, y: event.point.y };
    if (Math.hypot(point.x - start.x, point.y - start.y) > CLICK_TOLERANCE_PX) return;
    selectAt(context, point);
  },
};
