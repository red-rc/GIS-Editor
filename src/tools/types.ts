import type { Feature, Geometry } from 'geojson';
import type { Map as MapLibreMap, MapMouseEvent } from 'maplibre-gl';
import type { EditorFeature, MapStore } from '../store/mapStore';

export type NotifyTone = 'info' | 'success' | 'error';
export type NotifyFn = (message: string, tone?: NotifyTone) => void;

/** MapLibre mouse event routed from ToolManager to the active tool. */
export type ToolMouseEvent = MapMouseEvent;

/** Handler signature for map mouse events. */
export type ToolMouseHandler = (event: ToolMouseEvent, context: ToolContext) => void;

/** Mouse handler names implemented by the Tool contract. */
export type ToolMouseHandlerName =
  | 'onMouseDown'
  | 'onMouseMove'
  | 'onMouseUp'
  | 'onClick'
  | 'onDblClick'
  | 'onContextMenu';

export interface ToolDefinition {
  id: string;
  label: string;
  description: string;
  /** Icon name resolved by src/icons.ts. */
  icon: string;
  shortcut?: string;
  /** False for roadmap tools shown in the toolbar but not implemented yet. */
  available: boolean;
}

/** Properties consumed by the data-driven cursor-overlay and edit-overlay layers in MapView. */
export interface OverlayFeatureProps {
  kind: 'preview' | 'hover' | 'vertex' | 'vertex-snap' | 'phantom' | 'highlight' | 'brush';
  color?: string;
  width?: number;
  radius?: number;
  strokeColor?: string;
  strokeWidth?: number;
  [key: string]: unknown;
}

export type OverlayFeature = Feature<Geometry, OverlayFeatureProps>;

/**
 * Map surface for transient Stage 2/3 overlays. Sources/layers are created once on
 * style load; tools only call setData through these methods.
 */
export interface MapOverlay {
  /** Show at most one feature in `active-feature`; static-features excludes its id. */
  setActiveFeature(feature: EditorFeature | null): void;
  /** Replace permanent multi-selection overlay data (amber fixed style). */
  setMultiSelection(features: readonly EditorFeature[]): void;
  /** Replace `cursor-overlay` data (dashed preview, hover outline). */
  setCursorOverlay(features: readonly OverlayFeature[]): void;
  /** Replace `edit-overlay` data (edit vertex handles, phantom midpoints, snap/hover highlight). */
  setEditOverlay(features: readonly OverlayFeature[]): void;
}

export interface ToolContext {
  map: MapLibreMap;
  store: MapStore;
  notify: NotifyFn;
  overlay: MapOverlay;
}

/**
 * Contract for map tools. ToolManager routes MapLibre mouse events and keyboard
 * events to the active tool; tools mutate project state through ToolContext.store,
 * so later drawing/editing stages plug into the same toolbar, store, and event surface.
 */
export interface Tool {
  readonly definition: ToolDefinition;
  onActivate(context: ToolContext): void;
  onDeactivate(context: ToolContext): void;
  /** Called for a mouse-button press on the map (mousemove during a drag follows). */
  onMouseDown?: ToolMouseHandler;
  /** Called for mouse movement over the map. */
  onMouseMove?: ToolMouseHandler;
  /** Called for a mouse-button release on the map. */
  onMouseUp?: ToolMouseHandler;
  /** Called for a click (press and release without dragging) on the map. */
  onClick?: ToolMouseHandler;
  /** Called for a double-click on the map. */
  onDblClick?: ToolMouseHandler;
  /** Called for a secondary-button/context-menu gesture on the map. */
  onContextMenu?: ToolMouseHandler;
  /** Return true when the tool consumed the keyboard event. */
  onKeyDown?(event: KeyboardEvent, context: ToolContext): boolean | void;
  /** Cancel any uncommitted draft/drag; returns true when something was cancelled. */
  cancelInProgress?(context: ToolContext): boolean;
}
