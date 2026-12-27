import 'maplibre-gl/dist/maplibre-gl.css';
import './styles.css';

import { hydrateIcons, icon } from './icons';
import { MapView } from './map/mapView';
import {
  GEOJSON_FILTER,
  PROJECT_OPEN_FILTER,
  PROJECT_SAVE_FILTER,
  clearRetainedSaveHandle,
  confirmAction,
  fileStem,
  hasRetainedSaveHandle,
  pickTextFile,
  sanitizeFileName,
  saveTextFile,
  supportsNativeSavePicker,
  writeExistingTextFile,
} from './services/fileService';
import { parseGeoJSONForImport, parseProject, serializeGeoJSON, serializeProject } from './services/geojson';
import {
  computeBounds,
  findAdjacentFeature,
  findFeaturePosition,
  type GeometryKind,
} from './services/geometryOps';
import { mapStore, UNTITLED_PROJECT_NAME, type MapState } from './store/mapStore';
import { implementedTools, toolCatalog } from './tools';
import { ToolManager } from './tools/toolManager';
import type { ToolDefinition } from './tools/types';
import { initBrushBar } from './ui/brushBar';
import { initBucketBar } from './ui/bucketBar';
import { initStylePanel } from './ui/stylePanel';
import { initToasts, showToast } from './ui/toast';

function byId<T extends HTMLElement = HTMLElement>(id: string): T {
  const element = document.getElementById(id);
  if (!element) throw new Error(`Missing required element #${id}`);
  return element as T;
}

function errorMessage(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message.trim()) return error.message;
  if (typeof error === 'string' && error.trim()) return error;
  return fallback;
}

function runAction(fallbackMessage: string, task: () => Promise<void>): void {
  task().catch((error: unknown) => {
    // Handled errors are surfaced to the user as toasts; keep the console at warn level.
    console.warn(fallbackMessage, error);
    showToast(errorMessage(error, fallbackMessage), 'error');
  });
}

hydrateIcons(document);
initToasts(byId('toast-region'));
initStylePanel(byId('style-section'), mapStore);
initBrushBar(byId('brush-section'));
initBucketBar(byId('bucket-section'));

const mapView = new MapView(byId('map'), mapStore);
const toolbarEl = byId('toolbar');
const projectMenu = byId('project-menu');
const projectMenuButton = byId<HTMLButtonElement>('project-menu-button');
const projectMenuList = byId<HTMLDivElement>('project-menu-list');

if (!supportsNativeSavePicker()) {
  const limitation = 'Browser limitation: in this browser, Save downloads a new file each time.';
  for (const action of ['save-project', 'save-project-as']) {
    const item = projectMenuList.querySelector<HTMLElement>(`[data-action="${action}"]`);
    if (item) item.title = limitation;
  }
}

const toolManager = new ToolManager(
  {
    map: mapView.getMap(),
    store: mapStore,
    notify: (message, tone) => showToast(message, tone),
    overlay: mapView,
  },
  implementedTools,
);

/* -------------------------------------------------------------------------- */
/* Toolbar and inspector UI                                                   */
/* -------------------------------------------------------------------------- */

function buildToolbar(): void {
  toolbarEl.replaceChildren();

  const appendGroup = (definitions: readonly ToolDefinition[], plannedGroup: boolean): void => {
    for (const definition of definitions) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = plannedGroup ? 'tool-btn is-planned' : 'tool-btn';
      button.dataset.tool = definition.id;
      button.dataset.tooltip = plannedGroup
        ? `${definition.label} — coming soon`
        : `${definition.label}${definition.shortcut ? ` (${definition.shortcut})` : ''} — ${definition.description}`;
      button.setAttribute('aria-label', definition.label);
      button.setAttribute('aria-pressed', 'false');
      if (plannedGroup) button.setAttribute('aria-disabled', 'true');

      const iconSlot = document.createElement('span');
      iconSlot.className = 'tool-icon';
      iconSlot.innerHTML = icon(definition.icon, 20);
      button.appendChild(iconSlot);

      button.addEventListener('click', () => {
        if (!definition.available) {
          showToast(`${definition.label} is coming in a later stage.`, 'info');
          return;
        }
        toolManager.activate(definition.id);
      });

      toolbarEl.appendChild(button);
    }
  };

  const available = toolCatalog.filter((definition) => definition.available);
  const planned = toolCatalog.filter((definition) => !definition.available);

  const appendHistoryButton = (
    id: string,
    iconName: string,
    tooltip: string,
    label: string,
    action: () => void,
  ): void => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'tool-btn';
    button.id = id;
    button.dataset.tooltip = tooltip;
    button.setAttribute('aria-label', label);

    const iconSlot = document.createElement('span');
    iconSlot.className = 'tool-icon';
    iconSlot.innerHTML = icon(iconName, 20);
    button.appendChild(iconSlot);

    button.addEventListener('click', action);
    toolbarEl.appendChild(button);
  };

  appendHistoryButton('undo-btn', 'undo', 'Undo (Ctrl+Z)', 'Undo', performUndo);
  appendHistoryButton('redo-btn', 'redo', 'Redo (Ctrl+Y)', 'Redo', performRedo);
  const historySeparator = document.createElement('span');
  historySeparator.className = 'toolbar-sep';
  historySeparator.setAttribute('aria-hidden', 'true');
  toolbarEl.appendChild(historySeparator);

  appendGroup(available, false);
  if (available.length > 0 && planned.length > 0) {
    const separator = document.createElement('span');
    separator.className = 'toolbar-sep';
    separator.setAttribute('aria-hidden', 'true');
    toolbarEl.appendChild(separator);
  }
  appendGroup(planned, true);
}

function updateHistoryUi(): void {
  byId<HTMLButtonElement>('undo-btn').disabled = !mapStore.canUndo();
  byId<HTMLButtonElement>('redo-btn').disabled = !mapStore.canRedo();
}

function updateActiveToolUi(): void {
  const definition = toolManager.getActive()?.definition;
  byId('active-tool-name').textContent = definition?.label ?? 'No tool';
  byId('active-tool-hint').textContent = definition?.description ?? 'Choose a tool from the toolbar.';

  const activeIcon = byId('active-tool-icon');
  activeIcon.innerHTML = icon(definition?.icon ?? 'cursor', 17);

  const activeId = definition?.id ?? null;
  byId('brush-section').hidden = activeId !== 'edit';
  byId('bucket-section').hidden = activeId !== 'bucket';
  toolbarEl.querySelectorAll<HTMLButtonElement>('.tool-btn[data-tool]').forEach((button) => {
    const isActive = button.dataset.tool === activeId;
    button.classList.toggle('is-active', isActive);
    button.setAttribute('aria-pressed', String(isActive));
  });
}

function updateProjectStatus(state: Readonly<MapState>): void {
  const stateKind: 'new' | 'saved' | 'dirty' = state.dirty
    ? 'dirty'
    : state.filePath !== null || state.fileName !== UNTITLED_PROJECT_NAME
      ? 'saved'
      : 'new';

  const statusEl = byId('project-status');
  statusEl.dataset.state = stateKind;
  statusEl.title =
    state.filePath ?? (stateKind === 'new' ? 'Not saved to disk yet' : `${state.fileName} · ${stateKind === 'dirty' ? 'Unsaved changes' : 'Saved'}`);
  byId('status-file').textContent = state.fileName;
  byId('status-detail').textContent =
    stateKind === 'dirty' ? 'Unsaved changes' : stateKind === 'saved' ? 'Saved' : 'New project';
}

function updateInspector(state: Readonly<MapState>): void {
  // Position counters follow the primary selection, matching prev/next navigation targets.
  const polygons = findFeaturePosition(state.features, state.selectedFeatureId, 'polygon');
  const lines = findFeaturePosition(state.features, state.selectedFeatureId, 'line');

  byId('stat-features').textContent = String(state.features.length);
  byId('stat-polygons').textContent = `${polygons.index}/${polygons.total}`;
  byId('stat-lines').textContent = `${lines.index}/${lines.total}`;
  byId<HTMLButtonElement>('stat-polygons-prev').disabled = polygons.total === 0;
  byId<HTMLButtonElement>('stat-polygons-next').disabled = polygons.total === 0;
  byId<HTMLButtonElement>('stat-lines-prev').disabled = lines.total === 0;
  byId<HTMLButtonElement>('stat-lines-next').disabled = lines.total === 0;
  byId('selection-empty').hidden = state.selectedFeatureId !== null;

  const [lng, lat] = state.camera.center;
  byId('stat-camera').textContent = `${lng.toFixed(2)}, ${lat.toFixed(2)} · z${state.camera.zoom.toFixed(1)}`;
}

/** Select the adjacent feature of one kind, center it, and collapse any multi-selection. */
function navigateToAdjacentFeature(kind: GeometryKind, direction: 1 | -1): void {
  const state = mapStore.getState();
  const adjacent = findAdjacentFeature(state.features, state.selectedFeatureId, kind, direction);
  if (!adjacent) return;

  // Cancel any uncommitted draft/drag first so it cannot overwrite the new selection.
  toolManager.cancelActiveDraft();

  // Re-read after cancelling: the cancelled tool may have restored or replaced features.
  const fresh = mapStore.getState();
  const target =
    fresh.features.find((feature) => feature.properties.id === adjacent.properties.id) ?? null;
  if (!target) return;

  mapStore.setSelectedFeatureId(target.id);
  mapStore.setSelectedFeatureIds([target.id]);
  mapView.setActiveFeature(target);
  mapView.setMultiSelection([]);

  const bounds = computeBounds([target.geometry]);
  if (bounds) mapView.focusBounds(bounds);
}

function bindStatNavigation(): void {
  const bindings: readonly [string, GeometryKind, 1 | -1][] = [
    ['stat-polygons-prev', 'polygon', -1],
    ['stat-polygons-next', 'polygon', 1],
    ['stat-lines-prev', 'line', -1],
    ['stat-lines-next', 'line', 1],
  ];
  for (const [id, kind, direction] of bindings) {
    const button = byId<HTMLButtonElement>(id);
    button.addEventListener('click', (event) => {
      navigateToAdjacentFeature(kind, direction);
      // Pointer clicks leave focus on the button on some platforms, which would make the
      // Delete shortcut treat the keypress as button activation. Keyboard activation
      // (detail === 0) keeps focus so Enter/Space can keep cycling.
      if (event.detail > 0) button.blur();
    });
  }
}

function syncChrome(state: Readonly<MapState>): void {
  updateProjectStatus(state);
  updateInspector(state);
}

/* -------------------------------------------------------------------------- */
/* Project and data actions                                                   */
/* -------------------------------------------------------------------------- */

async function newProject(): Promise<void> {
  const confirmed = await confirmAction(
    'Start a new project? This clears all features from the map and resets the view.',
    {
      title: 'New Project',
      okLabel: 'New Project',
      cancelLabel: 'Cancel',
      kind: 'warning',
    },
  );
  if (!confirmed) return;

  clearRetainedSaveHandle();
  mapStore.resetProject();
  mapView.jumpToCamera(mapStore.getState().camera);
  toolManager.refreshActive();
  showToast('New project created.', 'success');
}

async function openProject(): Promise<void> {
  const current = mapStore.getState();
  if (current.dirty) {
    const discard = await confirmAction('You have unsaved changes. Discard them and open another project?', {
      title: 'Open Project',
      okLabel: 'Discard & Open',
      cancelLabel: 'Keep Editing',
      kind: 'warning',
    });
    if (!discard) return;
  }

  const picked = await pickTextFile(PROJECT_OPEN_FILTER, 'Open Project');
  if (!picked) return;

  // Parse and validate completely before touching store or map state.
  const loaded = parseProject(picked.text);
  clearRetainedSaveHandle();
  mapStore.loadProject({
    features: loaded.features,
    camera: loaded.camera,
    filePath: picked.path,
    fileName: picked.name,
  });
  mapView.jumpToCamera(loaded.camera);
  toolManager.refreshActive();

  const count = loaded.features.length;
  showToast(`Opened ${picked.name} with ${count} feature${count === 1 ? '' : 's'}.`, 'success');
}

async function saveProject(forceDialog: boolean): Promise<void> {
  const state = mapStore.getState();
  const camera = mapView.getCamera();
  const content = serializeProject(state.features, camera);

  let savedPath: string | null = null;
  let savedName: string;

  if (!forceDialog && (state.filePath || hasRetainedSaveHandle())) {
    const saved = await writeExistingTextFile(state.filePath, content);
    savedPath = saved.path;
    savedName = saved.name;
  } else {
    const stem = sanitizeFileName(fileStem(state.fileName), 'untitled');
    const defaultName = `${stem}.smproj`;
    const currentIsProjectFile = state.filePath?.toLowerCase().endsWith('.smproj') ?? false;
    const defaultPath = forceDialog && !currentIsProjectFile ? defaultName : (state.filePath ?? defaultName);
    const saved = await saveTextFile({
      title: forceDialog ? 'Save Project As' : 'Save Project',
      defaultName,
      defaultPath,
      filter: PROJECT_SAVE_FILTER,
      content,
      retainAsProjectHandle: true,
    });
    if (!saved) return;
    savedPath = saved.path;
    savedName = saved.name;
  }

  mapStore.markSaved(savedPath, savedName, camera);
  showToast(`Saved project to ${savedName}.`, 'success');
}

async function importGeoJSON(): Promise<void> {
  const picked = await pickTextFile(GEOJSON_FILTER, 'Import GeoJSON');
  if (!picked) return;

  const existingIds = new Set(mapStore.getState().features.map((feature) => feature.properties.id));
  const imported = parseGeoJSONForImport(picked.text, existingIds);

  // Merge into existing features; MapView receives the new array through the store.
  mapStore.addFeatures(imported.features);

  const bounds = computeBounds(imported.features.map((feature) => feature.geometry));
  if (bounds) mapView.focusBounds(bounds);

  const skippedText =
    imported.skipped > 0
      ? ` ${imported.skipped} unsupported feature${imported.skipped === 1 ? '' : 's'} skipped.`
      : '';
  showToast(
    `Imported ${imported.features.length} feature${imported.features.length === 1 ? '' : 's'} from ${picked.name}.${skippedText}`,
    'success',
  );
}

async function exportGeoJSON(): Promise<void> {
  const state = mapStore.getState();
  const stem = sanitizeFileName(fileStem(state.fileName), 'features');
  const defaultName = `${stem}.geojson`;

  const saved = await saveTextFile({
    title: 'Export GeoJSON',
    defaultName,
    defaultPath: defaultName,
    filter: GEOJSON_FILTER,
    content: serializeGeoJSON(state.features),
  });
  if (!saved) return;

  const count = state.features.length;
  showToast(`Exported ${count} feature${count === 1 ? '' : 's'} to ${saved.name}.`, 'success');
}

/* -------------------------------------------------------------------------- */
/* Project menu                                                               */
/* -------------------------------------------------------------------------- */

function isMenuOpen(): boolean {
  return !projectMenuList.hidden;
}

function setMenuOpen(open: boolean): void {
  projectMenuList.hidden = !open;
  projectMenuButton.setAttribute('aria-expanded', String(open));
  projectMenu.classList.toggle('is-open', open);

  if (open) {
    projectMenuList.querySelector<HTMLButtonElement>('[role="menuitem"]')?.focus();
  } else if (document.activeElement instanceof Node && projectMenuList.contains(document.activeElement)) {
    projectMenuButton.focus();
  }
}

function runMenuCommand(action: string): void {
  switch (action) {
    case 'new-project':
      runAction('Could not create a new project.', newProject);
      break;
    case 'open-project':
      runAction('Could not open the project.', openProject);
      break;
    case 'save-project':
      runAction('Could not save the project.', () => saveProject(false));
      break;
    case 'save-project-as':
      runAction('Could not save the project.', () => saveProject(true));
      break;
  }
}

projectMenuButton.addEventListener('click', (event) => {
  event.stopPropagation();
  setMenuOpen(!isMenuOpen());
});

projectMenuList.addEventListener('click', (event) => {
  const target = event.target;
  if (!(target instanceof Element)) return;
  const item = target.closest<HTMLButtonElement>('[data-action]');
  if (!item || !projectMenuList.contains(item)) return;
  const action = item.dataset.action;
  setMenuOpen(false);
  if (action) runMenuCommand(action);
});

projectMenuList.addEventListener('keydown', (event) => {
  if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp' && event.key !== 'Home' && event.key !== 'End') return;
  const items = Array.from(projectMenuList.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'));
  if (items.length === 0) return;

  event.preventDefault();
  const currentIndex = items.indexOf(document.activeElement as HTMLButtonElement);
  let nextIndex: number;
  if (event.key === 'ArrowDown') nextIndex = (currentIndex + 1) % items.length;
  else if (event.key === 'ArrowUp') nextIndex = (currentIndex - 1 + items.length) % items.length;
  else if (event.key === 'End') nextIndex = items.length - 1;
  else nextIndex = 0;

  items[nextIndex]?.focus();
});

document.addEventListener('pointerdown', (event) => {
  if (!isMenuOpen()) return;
  const target = event.target;
  if (target instanceof Node && !projectMenu.contains(target)) setMenuOpen(false);
});

window.addEventListener('blur', () => {
  if (isMenuOpen()) setMenuOpen(false);
});

/* -------------------------------------------------------------------------- */
/* Top bar buttons and keyboard shortcuts                                     */
/* -------------------------------------------------------------------------- */

byId<HTMLButtonElement>('import-geojson').addEventListener('click', () => {
  runAction('Could not import GeoJSON.', importGeoJSON);
});

byId<HTMLButtonElement>('export-geojson').addEventListener('click', () => {
  runAction('Could not export GeoJSON.', exportGeoJSON);
});

function isTextEntryTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  return target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT';
}

/** Buttons, links, and menu items keep their own Enter/Space activation. */
function isInteractiveControl(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return Boolean(target.closest('button, a, [role="menuitem"], [role="button"]'));
}

function performUndo(): void {
  toolManager.cancelActiveDraft();
  mapStore.undo();
}

function performRedo(): void {
  toolManager.cancelActiveDraft();
  mapStore.redo();
}

/** Delete the selected feature(s) as one undoable commit; returns true when something was removed. */
function deleteSelectedFeatures(): boolean {
  const state = mapStore.getState();
  const ids = new Set<string>();
  if (state.selectedFeatureId !== null) ids.add(state.selectedFeatureId);
  for (const id of state.selectedFeatureIds) ids.add(id);
  if (ids.size === 0) return false;
  const remaining = state.features.filter((feature) => !ids.has(feature.properties.id));
  if (remaining.length === state.features.length) return false;
  mapStore.setFeatures(remaining);
  return true;
}

function findAvailableToolByShortcut(key: string): ToolDefinition | undefined {
  return toolCatalog.find(
    (definition) =>
      definition.available &&
      definition.shortcut?.length === 1 &&
      definition.shortcut.toLowerCase() === key,
  );
}

document.addEventListener('keydown', (event) => {
  const textEntry = isTextEntryTarget(event.target);

  if (event.key === 'Escape') {
    if (isMenuOpen()) {
      event.preventDefault();
      setMenuOpen(false);
      return;
    }
    if (textEntry) return;
    if (toolManager.handleKeyDown(event)) event.preventDefault();
    return;
  }

  const primaryModifier = event.ctrlKey || event.metaKey;
  if (primaryModifier && !event.altKey) {
    const key = event.key.toLowerCase();
    if (key === 's') {
      event.preventDefault();
      if (event.repeat) return;
      runAction('Could not save the project.', () => saveProject(event.shiftKey));
      return;
    }
    if (key === 'o' && !event.shiftKey) {
      event.preventDefault();
      if (event.repeat) return;
      runAction('Could not open the project.', openProject);
      return;
    }
  }

  // Menus and text inputs own their keys; tool shortcuts and handlers must stay out of their way.
  if (isMenuOpen() || textEntry) return;

  if (primaryModifier && !event.altKey) {
    const key = event.key.toLowerCase();
    const redo = (key === 'z' && event.shiftKey) || key === 'y';
    const undo = key === 'z' && !event.shiftKey;
    if (undo || redo) {
      event.preventDefault();
      if (event.repeat) return;
      if (redo) performRedo();
      else performUndo();
      return;
    }
  }

  if (!primaryModifier && !event.altKey && !event.shiftKey && !event.repeat) {
    const shortcutTool = findAvailableToolByShortcut(event.key.toLowerCase());
    if (shortcutTool) {
      event.preventDefault();
      toolManager.activate(shortcutTool.id);
      return;
    }
  }

  // Enter/Escape/Backspace reach only the active tool; preventDefault when it consumes them.
  // Focused buttons/links keep their native keyboard activation instead.
  if (isInteractiveControl(event.target)) return;

  // Delete removes the selected polygon/line feature(s) as one undoable step, for every tool.
  if (
    event.key === 'Delete' &&
    !primaryModifier &&
    !event.altKey &&
    !event.repeat &&
    deleteSelectedFeatures()
  ) {
    event.preventDefault();
    return;
  }

  if (toolManager.handleKeyDown(event)) event.preventDefault();
});

/* -------------------------------------------------------------------------- */
/* Boot                                                                       */
/* -------------------------------------------------------------------------- */

buildToolbar();
updateHistoryUi();
bindStatNavigation();
toolManager.onChange(updateActiveToolUi);
toolManager.activate('pan');
syncChrome(mapStore.getState());
mapStore.subscribe(syncChrome);
mapStore.subscribe(updateHistoryUi);

if (import.meta.env.DEV) {
  // Dev-only inspection hook used by the external browser smoke-test harness.
  Object.assign(window, {
    __gisEditor: {
      map: mapView.getMap(),
      store: mapStore,
      toolManager,
    },
  });
}
