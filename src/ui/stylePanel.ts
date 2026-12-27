import {
  DEFAULT_LINE_STYLE,
  DEFAULT_POLYGON_STYLE,
  getDefaultStyle,
  updateDefaultStyle,
  type FeatureStyleDefaults,
} from '../services/geojson';
import {
  getGeometryKind,
  totalLineLengthKm,
  totalPolygonAreaKm2,
} from '../services/geometryOps';
import type { EditorFeature, EditorGeometry, FeatureProps, MapStore } from '../store/mapStore';
import { createColorPicker, type ColorPickerHandle } from './colorPicker';

type StylePatch = Partial<Pick<FeatureProps, 'stroke' | 'strokeWidth' | 'fill' | 'fillOpacity'>>;

const DEFAULTS_POLYGON_KEY = 'defaults:polygon';
const DEFAULTS_LINE_KEY = 'defaults:line';

let refreshStylePanelHook: (() => void) | null = null;

/** Re-sync the Appearance panel from current store/default state (used after external style updates). */
export function refreshStylePanel(): void {
  refreshStylePanelHook?.();
}

function formatNumber(value: number): string {
  return String(Math.round(value * 100) / 100);
}

const METRIC_FORMAT_TWO_DECIMALS = new Intl.NumberFormat('en-US', {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

const METRIC_FORMAT_UP_TO_SIX_DECIMALS = new Intl.NumberFormat('en-US', {
  maximumFractionDigits: 6,
});

function formatMetricValue(value: number, unit: string): string {
  if (!Number.isFinite(value) || value <= 0) return `0 ${unit}`;
  if (value >= 0.01) return `${METRIC_FORMAT_TWO_DECIMALS.format(value)} ${unit}`;
  const small = METRIC_FORMAT_UP_TO_SIX_DECIMALS.format(value);
  if (small === '0') return `0 ${unit}`;
  return `${small} ${unit}`;
}

export function formatAreaKm2(valueKm2: number): string {
  return formatMetricValue(valueKm2, 'km²');
}

export function formatLengthKm(valueKm: number): string {
  return formatMetricValue(valueKm, 'km');
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function makeElement<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
}

interface RangeControl {
  row: HTMLDivElement;
  input: HTMLInputElement;
  output: HTMLOutputElement;
}

function buildRangeRow(
  id: string,
  labelText: string,
  min: number,
  max: number,
  step: number,
): RangeControl {
  const row = makeElement('div', 'range-row');
  const head = makeElement('div', 'range-head');
  const label = makeElement('label', 'style-label', labelText);
  label.htmlFor = id;
  const output = makeElement('output', 'range-value');
  output.htmlFor = id;
  head.append(label, output);

  const input = makeElement('input', 'style-range');
  input.type = 'range';
  input.id = id;
  input.min = String(min);
  input.max = String(max);
  input.step = String(step);

  row.append(head, input);
  return { row, input, output };
}

interface ToggleControl {
  row: HTMLLabelElement;
  input: HTMLInputElement;
}

function buildToggleRow(id: string, labelText: string): ToggleControl {
  const row = makeElement('label', 'toggle-row');
  row.htmlFor = id;
  const input = makeElement('input', 'style-toggle');
  input.type = 'checkbox';
  input.id = id;
  const text = makeElement('span', undefined, labelText);
  row.append(input, text);
  return { row, input };
}

function styleFromFeature(feature: EditorFeature): FeatureStyleDefaults {
  return {
    stroke: feature.properties.stroke,
    strokeWidth: feature.properties.strokeWidth,
    fill: feature.properties.fill,
    fillOpacity: feature.properties.fillOpacity,
  };
}

/** Build and wire the compact style/defaults inspector panel. Subscribes to the store once. */
export function initStylePanel(root: HTMLElement, store: MapStore): void {
  root.replaceChildren();
  root.classList.add('style-section');
  if (!root.classList.contains('panel-section')) root.classList.add('panel-section');
  root.setAttribute('aria-labelledby', 'style-heading');

  const heading = makeElement('h3', 'panel-heading', 'Appearance');
  heading.id = 'style-heading';

  const modeRow = makeElement('div', 'style-mode-row');
  const modeLabel = makeElement('span', 'style-mode-label', 'New shape style');
  modeLabel.id = 'style-mode-label';
  modeRow.appendChild(modeLabel);

  const controls = makeElement('div', 'style-controls');

  const strokeGroup = makeElement('div', 'style-group');
  const fillGroup = makeElement('div', 'style-group');

  let strokePicker: ColorPickerHandle | null = null;
  let fillPicker: ColorPickerHandle | null = null;

  const selectedTargets = (): EditorFeature[] => {
    const state = store.getState();
    const ids =
      state.selectedFeatureIds.length > 0
        ? state.selectedFeatureIds
        : state.selectedFeatureId
          ? [state.selectedFeatureId]
          : [];
    if (ids.length === 0) return [];
    const idSet = new Set(ids);
    return state.features.filter((feature) => idSet.has(feature.properties.id));
  };

  const primaryOf = (targets: EditorFeature[]): EditorFeature | null => {
    const primaryId = store.getState().selectedFeatureId;
    if (primaryId) {
      const match = targets.find((feature) => feature.properties.id === primaryId);
      if (match) return match;
    }
    return targets[0] ?? null;
  };

  const areaRow = makeElement('div', 'overview-row area-row');
  areaRow.hidden = true;
  const areaLabel = makeElement('span', 'overview-label', 'Selected area');
  const areaControls = makeElement('span', 'area-controls');
  const areaValue = makeElement('span', 'overview-value area-value', '');
  areaValue.setAttribute('aria-live', 'polite');
  const areaUpdate = makeElement('button', 'area-update', 'Update');
  areaUpdate.type = 'button';
  areaControls.append(areaValue, areaUpdate);
  areaRow.append(areaLabel, areaControls);
  const areaNote = makeElement('span', 'area-note', '');
  areaNote.hidden = true;

  const lengthRow = makeElement('div', 'overview-row length-row');
  lengthRow.hidden = true;
  const lengthLabel = makeElement('span', 'overview-label', 'Selected length');
  const lengthControls = makeElement('span', 'length-controls');
  const lengthValue = makeElement('span', 'overview-value length-value', '');
  lengthValue.setAttribute('aria-live', 'polite');
  const lengthUpdate = makeElement('button', 'length-update', 'Update');
  lengthUpdate.type = 'button';
  lengthControls.append(lengthValue, lengthUpdate);
  lengthRow.append(lengthLabel, lengthControls);
  const lengthNote = makeElement('span', 'length-note', '');
  lengthNote.hidden = true;

  type AreaMode = 'hidden' | 'lines' | 'polygons';
  let areaMode: AreaMode = 'hidden';
  let areaLineCount = 0;
  let areaIdsKey = '';
  let areaGeometryRefs = new Map<string, EditorGeometry>();
  let areaValueKm2: number | null = null;
  let areaStale = false;
  let areaComputing = false;
  let areaToken = 0;

  const polygonSnapshot = (
    targets: EditorFeature[],
  ): {
    polygons: EditorFeature[];
    idsKey: string;
    refs: Map<string, EditorGeometry>;
    geometries: EditorGeometry[];
    lineCount: number;
  } => {
    const polygons = targets.filter(
      (feature) => getGeometryKind(feature.geometry) === 'polygon',
    );
    const refs = new Map<string, EditorGeometry>();
    const geometries: EditorGeometry[] = [];
    for (const feature of polygons) {
      refs.set(feature.properties.id, feature.geometry);
      geometries.push(feature.geometry);
    }
    return {
      polygons,
      idsKey: polygons.map((feature) => feature.properties.id).join('\u0001'),
      refs,
      geometries,
      lineCount: targets.length - polygons.length,
    };
  };

  const refsEqual = (
    left: Map<string, EditorGeometry>,
    right: Map<string, EditorGeometry>,
  ): boolean => {
    if (left.size !== right.size) return false;
    for (const [id, geometry] of left) {
      if (right.get(id) !== geometry) return false;
    }
    return true;
  };

  const renderArea = (): void => {
    if (areaMode === 'hidden') {
      areaRow.hidden = true;
      areaNote.hidden = true;
      areaNote.textContent = '';
      return;
    }
    areaRow.hidden = false;
    if (areaMode === 'lines') {
      areaValue.textContent = '—';
      areaUpdate.hidden = true;
      areaUpdate.disabled = true;
      areaNote.hidden = false;
      areaNote.textContent = `${areaLineCount} line${areaLineCount === 1 ? '' : 's'} selected — lines have no area`;
      return;
    }
    areaUpdate.hidden = false;
    areaUpdate.disabled = areaComputing;
    if (areaComputing && areaValueKm2 === null) {
      areaValue.textContent = 'Calculating…';
    } else if (areaValueKm2 !== null) {
      areaValue.textContent = formatAreaKm2(areaValueKm2);
    } else {
      areaValue.textContent = '—';
    }
    if (areaStale && !areaComputing) {
      areaNote.hidden = false;
      areaNote.textContent = 'Changed — press Update to recalculate';
    } else {
      areaNote.hidden = true;
      areaNote.textContent = '';
    }
  };

  const startAreaCompute = (
    idsKey: string,
    refs: Map<string, EditorGeometry>,
    geometries: EditorGeometry[],
  ): void => {
    const token = ++areaToken;
    areaIdsKey = idsKey;
    areaGeometryRefs = new Map(refs);
    areaStale = false;
    areaComputing = true;
    renderArea();
    setTimeout(() => {
      if (token !== areaToken) return;
      void (async () => {
        let total = 0;
        try {
          total = await totalPolygonAreaKm2(geometries);
        } catch {
          if (token !== areaToken) return;
          areaComputing = false;
          renderArea();
          return;
        }
        if (token !== areaToken) return;
        const latest = polygonSnapshot(selectedTargets());
        if (
          latest.polygons.length === 0 ||
          latest.idsKey !== areaIdsKey ||
          !refsEqual(latest.refs, areaGeometryRefs)
        ) {
          areaComputing = false;
          areaStale = true;
          renderArea();
          return;
        }
        areaValueKm2 = total;
        areaStale = false;
        areaComputing = false;
        renderArea();
      })();
    }, 0);
  };

  const syncArea = (): void => {
    const targets = selectedTargets();
    if (targets.length === 0) {
      areaToken += 1;
      areaMode = 'hidden';
      areaLineCount = 0;
      areaIdsKey = '';
      areaGeometryRefs = new Map();
      areaValueKm2 = null;
      areaStale = false;
      areaComputing = false;
      renderArea();
      return;
    }
    const snapshot = polygonSnapshot(targets);
    if (snapshot.polygons.length === 0) {
      areaToken += 1;
      areaMode = 'lines';
      areaLineCount = snapshot.lineCount;
      areaIdsKey = '';
      areaGeometryRefs = new Map();
      areaValueKm2 = null;
      areaStale = false;
      areaComputing = false;
      renderArea();
      return;
    }
    areaMode = 'polygons';
    areaLineCount = snapshot.lineCount;
    if (snapshot.idsKey !== areaIdsKey) {
      areaValueKm2 = null;
      startAreaCompute(snapshot.idsKey, snapshot.refs, snapshot.geometries);
      return;
    }
    if (!refsEqual(snapshot.refs, areaGeometryRefs)) {
      areaStale = true;
    }
    renderArea();
  };

  areaUpdate.addEventListener('click', () => {
    if (areaComputing) return;
    const snapshot = polygonSnapshot(selectedTargets());
    if (snapshot.polygons.length === 0) return;
    startAreaCompute(snapshot.idsKey, snapshot.refs, snapshot.geometries);
  });

  type LengthMode = 'hidden' | 'polygons' | 'lines';
  let lengthMode: LengthMode = 'hidden';
  let lengthPolygonCount = 0;
  let lengthIdsKey = '';
  let lengthGeometryRefs = new Map<string, EditorGeometry>();
  let lengthValueKm: number | null = null;
  let lengthStale = false;
  let lengthComputing = false;
  let lengthToken = 0;

  const lineSnapshot = (
    targets: EditorFeature[],
  ): {
    lines: EditorFeature[];
    idsKey: string;
    refs: Map<string, EditorGeometry>;
    geometries: EditorGeometry[];
    polygonCount: number;
  } => {
    const lines = targets.filter((feature) => getGeometryKind(feature.geometry) === 'line');
    const refs = new Map<string, EditorGeometry>();
    const geometries: EditorGeometry[] = [];
    for (const feature of lines) {
      refs.set(feature.properties.id, feature.geometry);
      geometries.push(feature.geometry);
    }
    return {
      lines,
      idsKey: lines.map((feature) => feature.properties.id).join('\u0001'),
      refs,
      geometries,
      polygonCount: targets.length - lines.length,
    };
  };

  const renderLength = (): void => {
    if (lengthMode === 'hidden') {
      lengthRow.hidden = true;
      lengthNote.hidden = true;
      lengthNote.textContent = '';
      return;
    }
    lengthRow.hidden = false;
    if (lengthMode === 'polygons') {
      lengthValue.textContent = '—';
      lengthUpdate.hidden = true;
      lengthUpdate.disabled = true;
      lengthNote.hidden = false;
      lengthNote.textContent = `${lengthPolygonCount} polygon${lengthPolygonCount === 1 ? '' : 's'} selected — polygons have no length`;
      return;
    }
    lengthUpdate.hidden = false;
    lengthUpdate.disabled = lengthComputing;
    if (lengthComputing && lengthValueKm === null) {
      lengthValue.textContent = 'Calculating…';
    } else if (lengthValueKm !== null) {
      lengthValue.textContent = formatLengthKm(lengthValueKm);
    } else {
      lengthValue.textContent = '—';
    }
    if (lengthStale && !lengthComputing) {
      lengthNote.hidden = false;
      lengthNote.textContent = 'Changed — press Update to recalculate';
    } else {
      lengthNote.hidden = true;
      lengthNote.textContent = '';
    }
  };

  const startLengthCompute = (
    idsKey: string,
    refs: Map<string, EditorGeometry>,
    geometries: EditorGeometry[],
  ): void => {
    const token = ++lengthToken;
    lengthIdsKey = idsKey;
    lengthGeometryRefs = new Map(refs);
    lengthStale = false;
    lengthComputing = true;
    renderLength();
    setTimeout(() => {
      if (token !== lengthToken) return;
      void (async () => {
        let total = 0;
        try {
          total = await totalLineLengthKm(geometries);
        } catch {
          if (token !== lengthToken) return;
          lengthComputing = false;
          renderLength();
          return;
        }
        if (token !== lengthToken) return;
        const latest = lineSnapshot(selectedTargets());
        if (
          latest.lines.length === 0 ||
          latest.idsKey !== lengthIdsKey ||
          !refsEqual(latest.refs, lengthGeometryRefs)
        ) {
          lengthComputing = false;
          lengthStale = true;
          renderLength();
          return;
        }
        lengthValueKm = total;
        lengthStale = false;
        lengthComputing = false;
        renderLength();
      })();
    }, 0);
  };

  const syncLength = (): void => {
    const targets = selectedTargets();
    if (targets.length === 0) {
      lengthToken += 1;
      lengthMode = 'hidden';
      lengthPolygonCount = 0;
      lengthIdsKey = '';
      lengthGeometryRefs = new Map();
      lengthValueKm = null;
      lengthStale = false;
      lengthComputing = false;
      renderLength();
      return;
    }
    const snapshot = lineSnapshot(targets);
    if (snapshot.lines.length === 0) {
      lengthToken += 1;
      lengthMode = 'polygons';
      lengthPolygonCount = snapshot.polygonCount;
      lengthIdsKey = '';
      lengthGeometryRefs = new Map();
      lengthValueKm = null;
      lengthStale = false;
      lengthComputing = false;
      renderLength();
      return;
    }
    lengthMode = 'lines';
    lengthPolygonCount = snapshot.polygonCount;
    if (snapshot.idsKey !== lengthIdsKey) {
      lengthValueKm = null;
      startLengthCompute(snapshot.idsKey, snapshot.refs, snapshot.geometries);
      return;
    }
    if (!refsEqual(snapshot.refs, lengthGeometryRefs)) {
      lengthStale = true;
    }
    renderLength();
  };

  lengthUpdate.addEventListener('click', () => {
    if (lengthComputing) return;
    const snapshot = lineSnapshot(selectedTargets());
    if (snapshot.lines.length === 0) return;
    startLengthCompute(snapshot.idsKey, snapshot.refs, snapshot.geometries);
  });

  const updateTargets = (computePatch: (feature: EditorFeature) => StylePatch | null): void => {
    const state = store.getState();
    const targets = selectedTargets();
    if (targets.length === 0) return;
    const targetIds = new Set(targets.map((feature) => feature.properties.id));
    let changed = false;
    const features = state.features.map((feature) => {
      if (!targetIds.has(feature.properties.id)) return feature;
      const patch = computePatch(feature);
      if (!patch || Object.keys(patch).length === 0) return feature;
      changed = true;
      return { ...feature, properties: { ...feature.properties, ...patch } };
    });
    if (changed) store.setFeatures(features);
  };

  const writeStyle = (patch: StylePatch): void => {
    if (selectedTargets().length > 0) {
      // Multi-target writes: stroke/strokeWidth on every target; fill/fillOpacity polygons only.
      updateTargets((feature) => {
        const featurePatch: StylePatch = {};
        if (patch.stroke !== undefined) featurePatch.stroke = patch.stroke;
        if (patch.strokeWidth !== undefined) featurePatch.strokeWidth = patch.strokeWidth;
        if (getGeometryKind(feature.geometry) === 'polygon') {
          if (patch.fill !== undefined) featurePatch.fill = patch.fill;
          if (patch.fillOpacity !== undefined) featurePatch.fillOpacity = patch.fillOpacity;
        }
        return featurePatch;
      });
      return;
    }

    const polygonPatch: Partial<FeatureStyleDefaults> = {};
    const linePatch: Partial<FeatureStyleDefaults> = {};
    if (patch.stroke !== undefined) {
      polygonPatch.stroke = patch.stroke;
      linePatch.stroke = patch.stroke;
    }
    if (patch.strokeWidth !== undefined) {
      polygonPatch.strokeWidth = patch.strokeWidth;
      linePatch.strokeWidth = patch.strokeWidth;
    }
    if (patch.fill !== undefined) {
      polygonPatch.fill = patch.fill;
      linePatch.fill = patch.fill;
    }
    if (patch.fillOpacity !== undefined) polygonPatch.fillOpacity = patch.fillOpacity;
    updateDefaultStyle('polygon', polygonPatch);
    updateDefaultStyle('line', linePatch);
    sync();
  };

  const initialDefaults = getDefaultStyle('polygon');
  strokePicker = createColorPicker({
    label: 'Stroke',
    value: initialDefaults.stroke,
    onChange: (hex) => writeStyle({ stroke: hex }),
    onBeginChange: () => store.beginHistoryTransaction(),
    onEndChange: () => store.endHistoryTransaction(),
  });
  fillPicker = createColorPicker({
    label: 'Fill',
    value: initialDefaults.fill,
    onChange: (hex) => writeStyle({ fill: hex }),
    onBeginChange: () => store.beginHistoryTransaction(),
    onEndChange: () => store.endHistoryTransaction(),
  });

  const strokeWidth = buildRangeRow('style-stroke-width', 'Stroke width', 0, 15, 0.5);
  const noStroke = buildToggleRow('style-no-stroke', 'Remove border');
  strokeGroup.append(strokePicker.element, strokeWidth.row, noStroke.row);

  const fillOpacity = buildRangeRow('style-fill-opacity', 'Fill opacity', 0, 100, 1);
  const noFill = buildToggleRow('style-no-fill', 'Remove fill');
  fillGroup.append(fillPicker.element, fillOpacity.row, noFill.row);

  controls.append(strokeGroup, fillGroup);
  root.append(heading, modeRow, controls, areaRow, areaNote, lengthRow, lengthNote);

  const rememberedWidth = new Map<string, number>();
  const rememberedOpacity = new Map<string, number>();

  const rememberWidth = (value: number): void => {
    if (value <= 0) return;
    const targets = selectedTargets();
    if (targets.length > 0) {
      for (const target of targets) rememberedWidth.set(target.properties.id, value);
    } else {
      rememberedWidth.set(DEFAULTS_POLYGON_KEY, value);
      rememberedWidth.set(DEFAULTS_LINE_KEY, value);
    }
  };

  const rememberOpacity = (value: number): void => {
    if (value <= 0) return;
    const targets = selectedTargets().filter((target) => getGeometryKind(target.geometry) === 'polygon');
    if (targets.length > 0) {
      for (const target of targets) rememberedOpacity.set(target.properties.id, value);
    } else if (selectedTargets().length === 0) {
      rememberedOpacity.set(DEFAULTS_POLYGON_KEY, value);
    }
  };

  const defaultWidthForFeature = (feature: EditorFeature): number => {
    return getGeometryKind(feature.geometry) === 'polygon'
      ? DEFAULT_POLYGON_STYLE.strokeWidth
      : DEFAULT_LINE_STYLE.strokeWidth;
  };

  for (const input of [strokeWidth.input, fillOpacity.input]) {
    input.addEventListener('pointerdown', () => store.beginHistoryTransaction());
    input.addEventListener('focus', () => store.beginHistoryTransaction());
    input.addEventListener('pointerup', () => store.endHistoryTransaction());
    input.addEventListener('pointercancel', () => store.endHistoryTransaction());
    input.addEventListener('change', () => store.endHistoryTransaction());
    input.addEventListener('blur', () => store.endHistoryTransaction());
  }

  strokeWidth.input.addEventListener('input', () => {
    const parsed = Number(strokeWidth.input.value);
    if (!Number.isFinite(parsed)) return;
    const value = clamp(parsed, 0, 15);
    rememberWidth(value);
    writeStyle({ strokeWidth: value });
  });

  fillOpacity.input.addEventListener('input', () => {
    const parsed = Number(fillOpacity.input.value);
    if (!Number.isFinite(parsed)) return;
    const percent = clamp(parsed, 0, 100);
    const value = percent / 100;
    rememberOpacity(value);
    writeStyle({ fillOpacity: value });
  });

  noStroke.input.addEventListener('change', () => {
    const targets = selectedTargets();
    if (targets.length > 0) {
      if (noStroke.input.checked) {
        for (const target of targets) {
          if (target.properties.strokeWidth > 0) {
            rememberedWidth.set(target.properties.id, target.properties.strokeWidth);
          }
        }
        writeStyle({ strokeWidth: 0 });
      } else {
        const primary = primaryOf(targets);
        updateTargets((feature) => {
          const id = feature.properties.id;
          const remembered = rememberedWidth.get(id);
          if (remembered !== undefined && remembered > 0) return { strokeWidth: remembered };
          if (targets.length <= 1) return { strokeWidth: defaultWidthForFeature(feature) };
          if (primary) {
            const primaryRemembered = rememberedWidth.get(primary.properties.id);
            if (primaryRemembered !== undefined && primaryRemembered > 0) {
              return { strokeWidth: primaryRemembered };
            }
            return { strokeWidth: defaultWidthForFeature(primary) };
          }
          return { strokeWidth: DEFAULT_POLYGON_STYLE.strokeWidth };
        });
      }
      return;
    }

    const polygonStyle = getDefaultStyle('polygon');
    const lineStyle = getDefaultStyle('line');
    if (noStroke.input.checked) {
      if (polygonStyle.strokeWidth > 0) rememberedWidth.set(DEFAULTS_POLYGON_KEY, polygonStyle.strokeWidth);
      if (lineStyle.strokeWidth > 0) rememberedWidth.set(DEFAULTS_LINE_KEY, lineStyle.strokeWidth);
      updateDefaultStyle('polygon', { strokeWidth: 0 });
      updateDefaultStyle('line', { strokeWidth: 0 });
    } else {
      const rememberedPolygon = rememberedWidth.get(DEFAULTS_POLYGON_KEY);
      const rememberedLine = rememberedWidth.get(DEFAULTS_LINE_KEY);
      updateDefaultStyle('polygon', {
        strokeWidth:
          rememberedPolygon !== undefined && rememberedPolygon > 0
            ? rememberedPolygon
            : DEFAULT_POLYGON_STYLE.strokeWidth,
      });
      updateDefaultStyle('line', {
        strokeWidth:
          rememberedLine !== undefined && rememberedLine > 0 ? rememberedLine : DEFAULT_LINE_STYLE.strokeWidth,
      });
    }
    sync();
  });

  noFill.input.addEventListener('change', () => {
    const polygonDefault = getDefaultStyle('polygon');
    const targets = selectedTargets();
    if (targets.length > 0) {
      const polygonTargets = targets.filter((target) => getGeometryKind(target.geometry) === 'polygon');
      if (polygonTargets.length === 0) {
        sync();
        return;
      }
      if (noFill.input.checked) {
        for (const target of polygonTargets) {
          if (target.properties.fillOpacity > 0) {
            rememberedOpacity.set(target.properties.id, target.properties.fillOpacity);
          }
        }
        writeStyle({ fillOpacity: 0 });
      } else {
        const primary = primaryOf(targets);
        const primaryRemembered = primary ? rememberedOpacity.get(primary.properties.id) : undefined;
        updateTargets((feature) => {
          if (getGeometryKind(feature.geometry) !== 'polygon') return null;
          const remembered = rememberedOpacity.get(feature.properties.id);
          if (remembered !== undefined && remembered > 0) return { fillOpacity: remembered };
          if (targets.length <= 1) return { fillOpacity: DEFAULT_POLYGON_STYLE.fillOpacity };
          if (primaryRemembered !== undefined && primaryRemembered > 0) {
            return { fillOpacity: primaryRemembered };
          }
          return { fillOpacity: DEFAULT_POLYGON_STYLE.fillOpacity };
        });
      }
      return;
    }

    if (noFill.input.checked) {
      if (polygonDefault.fillOpacity > 0) rememberedOpacity.set(DEFAULTS_POLYGON_KEY, polygonDefault.fillOpacity);
      updateDefaultStyle('polygon', { fillOpacity: 0 });
    } else {
      const remembered = rememberedOpacity.get(DEFAULTS_POLYGON_KEY);
      updateDefaultStyle('polygon', {
        fillOpacity:
          remembered !== undefined && remembered > 0 ? remembered : DEFAULT_POLYGON_STYLE.fillOpacity,
      });
    }
    sync();
  });

  function sync(): void {
    const targets = selectedTargets();
    const feature = primaryOf(targets);
    const selected = targets.length > 0 && feature !== null;
    const styles = feature ? styleFromFeature(feature) : getDefaultStyle('polygon');
    const hasPolygon = targets.some((target) => getGeometryKind(target.geometry) === 'polygon');

    modeLabel.textContent = selected ? 'Object style' : 'New shape style';

    strokePicker?.setValue(styles.stroke);
    fillPicker?.setValue(styles.fill);

    strokeWidth.input.value = String(clamp(styles.strokeWidth, 0, 15));
    strokeWidth.output.textContent = `${formatNumber(styles.strokeWidth)} px`;
    noStroke.input.checked = styles.strokeWidth === 0;

    const opacityPercent = Math.round(clamp(styles.fillOpacity, 0, 1) * 100);
    fillOpacity.input.value = String(opacityPercent);
    fillOpacity.output.textContent = `${opacityPercent}%`;
    noFill.input.checked = styles.fillOpacity === 0;

    const fillApplicable = !selected || hasPolygon;
    fillGroup.classList.toggle('is-disabled', !fillApplicable);
    fillPicker?.setDisabled(!fillApplicable);
    fillOpacity.input.disabled = !fillApplicable;
    noFill.input.disabled = !fillApplicable;
    noFill.row.classList.toggle('is-disabled', !fillApplicable);

    syncArea();
    syncLength();
  }

  refreshStylePanelHook = sync;
  store.subscribe(sync);
  sync();
}
