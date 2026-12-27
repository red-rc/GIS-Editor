import { STATIC_FEATURE_HIT_LAYERS } from '../map/featureLayerIds';
import { getGeometryKind } from '../services/geometryOps';
import { updateDefaultStyle } from '../services/geojson';
import type { EditorFeature } from '../store/mapStore';
import { getBucketStyle, refreshBucketBar, setBucketStyle } from '../ui/bucketBar';
import { refreshStylePanel } from '../ui/stylePanel';
import type { Tool, ToolContext } from './types';
import {
  distancePx,
  findFeatureAtWithPriority,
  findFeaturesAtPriority,
  hoverOutlineFeature,
  nextCyclicFeature,
  sampleFeatureColor,
  screenPointOf,
  setMapCursor,
  type ScreenPoint,
} from './toolUtils';

const HIT_TOLERANCE_PX = 8;
/** Alt+click cycling restarts from the first hit when the pointer moves beyond this many pixels. */
const CYCLE_RESET_RADIUS_PX = 8;

export function createColorPickerTool(): Tool {
  let hoveredId: string | null = null;
  let lastSampledId: string | null = null;
  let lastSamplePoint: ScreenPoint | null = null;
  let restoreDoubleClickZoom = false;

  const clearOverlay = (context: ToolContext): void => {
    hoveredId = null;
    context.overlay.setCursorOverlay([]);
    setMapCursor(context.map, 'crosshair');
  };

  const applySample = (context: ToolContext, feature: EditorFeature): void => {
    const sample = sampleFeatureColor(feature);
    if (sample.channel === 'stroke') {
      updateDefaultStyle('polygon', { stroke: sample.color });
      updateDefaultStyle('line', { stroke: sample.color });
    } else {
      updateDefaultStyle('polygon', { fill: sample.color });
      updateDefaultStyle('line', { fill: sample.color });
      setBucketStyle({ ...getBucketStyle(), fill: sample.color });
    }
    refreshStylePanel();
    refreshBucketBar();
    const geometryLabel = getGeometryKind(feature.geometry) === 'polygon' ? 'polygon' : 'line';
    const suffix =
      sample.channel === 'fill'
        ? 'New shapes and bucket fill will use it.'
        : 'New shapes will use it.';
    context.notify(
      `Picked ${sample.channel} color ${sample.color} from ${geometryLabel}. ${suffix}`,
      'success',
    );
  };

  return {
    definition: {
      id: 'picker',
      label: 'Color Picker',
      description:
        'Click a polygon or line to pick its color for new shapes. Alt+click picks the next overlapping feature.',
      icon: 'eyedropper',
      shortcut: 'I',
      available: true,
    },

    onActivate(context) {
      hoveredId = null;
      lastSampledId = null;
      lastSamplePoint = null;
      context.overlay.setCursorOverlay([]);
      setMapCursor(context.map, 'crosshair');
      restoreDoubleClickZoom = context.map.doubleClickZoom.isEnabled();
      if (restoreDoubleClickZoom) context.map.doubleClickZoom.disable();
    },

    onDeactivate(context) {
      hoveredId = null;
      lastSampledId = null;
      lastSamplePoint = null;
      context.overlay.setCursorOverlay([]);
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
        context.overlay.setCursorOverlay([hoverOutlineFeature(feature)]);
        setMapCursor(context.map, 'crosshair');
      } else {
        context.overlay.setCursorOverlay([]);
        setMapCursor(context.map, 'crosshair');
      }
    },

    onMouseDown(event, context) {
      if (event.originalEvent.button !== 0) return;
      const point = screenPointOf(event);
      const ordered = findFeaturesAtPriority(
        context.map,
        context.store.getState().features,
        point,
        HIT_TOLERANCE_PX,
        STATIC_FEATURE_HIT_LAYERS,
      );
      if (ordered.length === 0) return;

      let target: EditorFeature | undefined;
      if (event.originalEvent.altKey) {
        const nearPrevious =
          lastSamplePoint !== null && distancePx(point, lastSamplePoint) <= CYCLE_RESET_RADIUS_PX;
        const anchorId = nearPrevious ? lastSampledId : null;
        target = nextCyclicFeature(ordered, anchorId) ?? ordered[0];
      } else {
        target = ordered[0];
      }
      if (!target) return;

      lastSampledId = target.properties.id;
      lastSamplePoint = { x: point.x, y: point.y };
      applySample(context, target);
    },

    cancelInProgress(context) {
      const hadState = hoveredId !== null || lastSampledId !== null || lastSamplePoint !== null;
      lastSampledId = null;
      lastSamplePoint = null;
      clearOverlay(context);
      return hadState;
    },
  };
}

export const colorPickerTool: Tool = createColorPickerTool();
