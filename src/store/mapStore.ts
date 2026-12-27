import type { Feature, LineString, MultiLineString, MultiPolygon, Polygon } from 'geojson';

/**
 * Style and identity metadata stored on every editable vector feature.
 * Geometry and UI live on the frontend; this contract is shared by all later tools.
 */
export interface FeatureProps {
  id: string;
  stroke: string;
  strokeWidth: number;
  fill: string;
  fillOpacity: number;
}

/** Geometry types supported by the editor in Stage 1. */
export type EditorGeometry = Polygon | MultiPolygon | LineString | MultiLineString;

export interface EditorFeature extends Feature<EditorGeometry, FeatureProps> {
  id: string;
  geometry: EditorGeometry;
  properties: FeatureProps;
}

export interface CameraState {
  center: [number, number];
  zoom: number;
  bearing: number;
  pitch: number;
}

export interface MapState {
  features: EditorFeature[];
  camera: CameraState;
  /** Transient Stage 3 primary selection; never persisted in project files or exports. */
  selectedFeatureId: string | null;
  /** Transient Stage 4 multi-selection; invariant: primary is always included or null. Never persisted. */
  selectedFeatureIds: string[];
  /** Absolute path of the last opened/saved project when running inside Tauri. */
  filePath: string | null;
  /** Display name of the project file, or "Untitled project". */
  fileName: string;
  dirty: boolean;
}

export const UNTITLED_PROJECT_NAME = 'Untitled project';

export const DEFAULT_CAMERA: CameraState = {
  center: [20, 22],
  zoom: 1.75,
  bearing: 0,
  pitch: 0,
};

function createInitialState(): MapState {
  return {
    features: [],
    camera: cloneCamera(DEFAULT_CAMERA),
    selectedFeatureId: null,
    selectedFeatureIds: [],
    filePath: null,
    fileName: UNTITLED_PROJECT_NAME,
    dirty: false,
  };
}

export function cloneCamera(camera: CameraState): CameraState {
  return {
    center: [camera.center[0], camera.center[1]],
    zoom: camera.zoom,
    bearing: camera.bearing,
    pitch: camera.pitch,
  };
}

export function camerasEqual(a: CameraState, b: CameraState, epsilon = 1e-7): boolean {
  return (
    Math.abs(a.center[0] - b.center[0]) <= epsilon &&
    Math.abs(a.center[1] - b.center[1]) <= epsilon &&
    Math.abs(a.zoom - b.zoom) <= epsilon &&
    Math.abs(a.bearing - b.bearing) <= epsilon &&
    Math.abs(a.pitch - b.pitch) <= epsilon
  );
}

export const HISTORY_LIMIT = 20;

export type MapStoreListener = (state: Readonly<MapState>) => void;

/**
 * Central application store. Geometry and UI stay on the frontend; MapView subscribes
 * to feature changes while action handlers subscribe for status and inspector updates.
 */
export class MapStore {
  private state: MapState = createInitialState();
  private readonly listeners = new Set<MapStoreListener>();
  /** Private undo/redo stacks hold prior/next features array references (structural sharing, no copies). */
  private readonly past: EditorFeature[][] = [];
  private readonly future: EditorFeature[][] = [];
  private historyTransactionDepth = 0;
  private transactionRecorded = false;

  getState(): Readonly<MapState> {
    return this.state;
  }

  subscribe(listener: MapStoreListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Select a single feature (Stage 3 contract): primary and ids stay in sync. */
  setSelectedFeatureId(id: string | null): void {
    const ids = id ? [id] : [];
    const sameIds =
      this.state.selectedFeatureIds.length === ids.length &&
      ids.every((item, index) => this.state.selectedFeatureIds[index] === item);
    if (this.state.selectedFeatureId === id && sameIds) return;
    this.update({ selectedFeatureId: id, selectedFeatureIds: ids });
  }

  /** Select multiple features (Stage 4 brush selection). Dedupes, prunes to existing ids, and keeps primary in sync. */
  setSelectedFeatureIds(ids: readonly string[]): void {
    const existing = new Set(this.state.features.map((feature) => feature.properties.id));
    const seen = new Set<string>();
    const nextIds: string[] = [];
    for (const id of ids) {
      if (seen.has(id) || !existing.has(id)) continue;
      seen.add(id);
      nextIds.push(id);
    }
    const previousPrimary = this.state.selectedFeatureId;
    const primary =
      previousPrimary !== null && seen.has(previousPrimary)
        ? previousPrimary
        : (nextIds[0] ?? null);
    const sameIds =
      this.state.selectedFeatureIds.length === nextIds.length &&
      nextIds.every((item, index) => this.state.selectedFeatureIds[index] === item);
    if (primary === previousPrimary && sameIds) return;
    this.update({ selectedFeatureId: primary, selectedFeatureIds: nextIds });
  }

  canUndo(): boolean {
    return this.past.length > 0;
  }

  canRedo(): boolean {
    return this.future.length > 0;
  }

  /** Begin a gesture-scoped history transaction (nested calls coalesce until the outermost ends). */
  beginHistoryTransaction(): void {
    if (this.historyTransactionDepth === 0) this.transactionRecorded = false;
    this.historyTransactionDepth += 1;
  }

  /** End the current gesture transaction. Stray calls and nested ends are safe. */
  endHistoryTransaction(): void {
    if (this.historyTransactionDepth === 0) return;
    this.historyTransactionDepth -= 1;
    if (this.historyTransactionDepth === 0) this.transactionRecorded = false;
  }

  /** Restore the previous feature snapshot. Returns false when nothing can be undone. */
  undo(): boolean {
    this.historyTransactionDepth = 0;
    this.transactionRecorded = false;
    if (this.past.length === 0) return false;
    const previous = this.past.pop() as EditorFeature[];
    this.pushCapped(this.future, this.state.features);
    this.update({ features: previous, dirty: true, ...this.pruneSelection(previous) });
    return true;
  }

  /** Re-apply the next feature snapshot. Returns false when nothing can be redone. */
  redo(): boolean {
    this.historyTransactionDepth = 0;
    this.transactionRecorded = false;
    if (this.future.length === 0) return false;
    const next = this.future.pop() as EditorFeature[];
    this.pushCapped(this.past, this.state.features);
    this.update({ features: next, dirty: true, ...this.pruneSelection(next) });
    return true;
  }

  /** Replace all features (for edit/delete tools). Marks the project dirty and prunes stale selection. */
  setFeatures(features: EditorFeature[]): void {
    if (this.isSameFeatures(this.state.features, features)) return;
    this.recordHistory();
    const patch: Partial<MapState> = { features, dirty: true, ...this.pruneSelection(features) };
    this.update(patch);
  }

  /** Append imported features to the current project. Marks the project dirty. */
  addFeatures(features: EditorFeature[]): void {
    if (features.length === 0) return;
    this.recordHistory();
    this.update({ features: [...this.state.features, ...features], dirty: true });
  }

  /** Store the camera reported by the map. */
  setCamera(camera: CameraState, markDirty = true): void {
    if (camerasEqual(this.state.camera, camera)) return;
    this.update({ camera: cloneCamera(camera), dirty: markDirty ? true : this.state.dirty });
  }

  /** Restore a parsed project. The map camera is updated separately by MapView. */
  loadProject(input: {
    features: EditorFeature[];
    camera: CameraState;
    filePath: string | null;
    fileName: string;
  }): void {
    this.clearHistory();
    this.update({
      features: input.features,
      camera: cloneCamera(input.camera),
      selectedFeatureId: null,
      selectedFeatureIds: [],
      filePath: input.filePath,
      fileName: input.fileName,
      dirty: false,
    });
  }

  /** Mark the current project as persisted, optionally syncing the camera that was saved. */
  markSaved(filePath: string | null, fileName: string, camera?: CameraState): void {
    this.update({
      filePath,
      fileName,
      dirty: false,
      ...(camera ? { camera: cloneCamera(camera) } : {}),
    });
  }

  /** Clear the project back to its initial state. */
  resetProject(): void {
    this.clearHistory();
    this.update(createInitialState());
  }

  private recordHistory(): void {
    if (this.historyTransactionDepth > 0) {
      if (this.transactionRecorded) return;
      this.transactionRecorded = true;
    }
    this.pushCapped(this.past, this.state.features);
    this.future.length = 0;
  }

  private pushCapped(stack: EditorFeature[][], features: EditorFeature[]): void {
    stack.push(features);
    if (stack.length > HISTORY_LIMIT) stack.splice(0, stack.length - HISTORY_LIMIT);
  }

  private clearHistory(): void {
    this.past.length = 0;
    this.future.length = 0;
    this.historyTransactionDepth = 0;
    this.transactionRecorded = false;
  }

  private isSameFeatures(a: readonly EditorFeature[], b: readonly EditorFeature[]): boolean {
    if (a === b) return true;
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (a[i] !== b[i]) return false;
    }
    return true;
  }

  private pruneSelection(features: readonly EditorFeature[]): Partial<MapState> {
    const survivingIds = new Set(features.map((feature) => feature.properties.id));
    const nextIds = this.state.selectedFeatureIds.filter((id) => survivingIds.has(id));
    const selected = this.state.selectedFeatureId;
    const stillPresent = selected !== null && survivingIds.has(selected);
    const nextPrimary = stillPresent ? selected : (nextIds[0] ?? null);
    const sameIds =
      this.state.selectedFeatureIds.length === nextIds.length &&
      nextIds.every((item, index) => this.state.selectedFeatureIds[index] === item);
    const patch: Partial<MapState> = {};
    if (!sameIds) patch.selectedFeatureIds = nextIds;
    if (nextPrimary !== selected) patch.selectedFeatureId = nextPrimary;
    return patch;
  }

  private update(patch: Partial<MapState>): void {
    this.state = { ...this.state, ...patch };
    this.emit();
  }

  private emit(): void {
    for (const listener of this.listeners) listener(this.state);
  }
}

export const mapStore = new MapStore();
