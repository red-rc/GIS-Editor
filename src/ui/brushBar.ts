import type { SimplifyLevel } from '../services/geometryOps';

export interface BrushState {
  enabled: boolean;
  radiusPx: number;
  simplifyLevel: SimplifyLevel;
}

type BrushListener = (state: Readonly<BrushState>) => void;

const MIN_RADIUS_PX = 20;
const MAX_RADIUS_PX = 200;

let state: BrushState = {
  enabled: false,
  radiusPx: 80,
  simplifyLevel: 'medium',
};

const listeners = new Set<BrushListener>();

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function emit(): void {
  for (const listener of listeners) listener(state);
}

export function getBrushState(): Readonly<BrushState> {
  return state;
}

export function setBrushEnabled(enabled: boolean): void {
  if (state.enabled === enabled) return;
  state = { ...state, enabled };
  emit();
  render();
}

export function subscribeBrush(listener: BrushListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

let toggleButton: HTMLButtonElement | null = null;
let radiusInput: HTMLInputElement | null = null;
let radiusValue: HTMLOutputElement | null = null;
let simplifySelect: HTMLSelectElement | null = null;

function render(): void {
  if (toggleButton) {
    toggleButton.setAttribute('aria-pressed', String(state.enabled));
    toggleButton.classList.toggle('is-active', state.enabled);
  }
  if (radiusInput) radiusInput.value = String(state.radiusPx);
  if (radiusValue) radiusValue.textContent = `${Math.round(state.radiusPx)} px`;
  if (simplifySelect) simplifySelect.value = state.simplifyLevel;
}

/** Build and wire the Edit-mode brush settings panel. State persists across hide/show. */
export function initBrushBar(root: HTMLElement): void {
  root.replaceChildren();
  root.classList.add('brush-section');
  if (!root.classList.contains('panel-section')) root.classList.add('panel-section');
  root.setAttribute('aria-labelledby', 'brush-heading');

  const heading = document.createElement('h3');
  heading.className = 'panel-heading';
  heading.id = 'brush-heading';
  heading.textContent = 'Brush selection';

  const toggle = document.createElement('button');
  toggle.type = 'button';
  toggle.id = 'brush-toggle';
  toggle.className = 'brush-toggle';
  toggle.textContent = 'Brush selection';
  toggle.setAttribute('aria-pressed', String(state.enabled));
  toggle.addEventListener('click', () => {
    setBrushEnabled(!state.enabled);
  });

  const radiusRow = document.createElement('div');
  radiusRow.className = 'range-row';
  const radiusHead = document.createElement('div');
  radiusHead.className = 'range-head';
  const radiusLabel = document.createElement('label');
  radiusLabel.className = 'style-label';
  radiusLabel.htmlFor = 'brush-radius';
  radiusLabel.textContent = 'Radius';
  const output = document.createElement('output');
  output.className = 'range-value';
  output.htmlFor = 'brush-radius';
  output.textContent = `${Math.round(state.radiusPx)} px`;
  radiusHead.append(radiusLabel, output);

  const range = document.createElement('input');
  range.type = 'range';
  range.id = 'brush-radius';
  range.className = 'style-range';
  range.min = String(MIN_RADIUS_PX);
  range.max = String(MAX_RADIUS_PX);
  range.step = '5';
  range.value = String(state.radiusPx);
  range.addEventListener('input', () => {
    const parsed = Number(range.value);
    if (!Number.isFinite(parsed)) return;
    const next = clamp(parsed, MIN_RADIUS_PX, MAX_RADIUS_PX);
    if (next === state.radiusPx) return;
    state = { ...state, radiusPx: next };
    emit();
    render();
  });
  radiusRow.append(radiusHead, range);

  const simplifyRow = document.createElement('div');
  simplifyRow.className = 'brush-select-row';
  const simplifyLabel = document.createElement('label');
  simplifyLabel.className = 'style-label';
  simplifyLabel.htmlFor = 'brush-simplify';
  simplifyLabel.textContent = 'Simplification:';
  const select = document.createElement('select');
  select.id = 'brush-simplify';
  select.className = 'brush-select';
  const options: { value: SimplifyLevel; label: string }[] = [
    { value: 'low', label: 'Low' },
    { value: 'medium', label: 'Medium' },
    { value: 'high', label: 'High' },
  ];
  for (const option of options) {
    const element = document.createElement('option');
    element.value = option.value;
    element.textContent = option.label;
    select.appendChild(element);
  }
  select.value = state.simplifyLevel;
  select.addEventListener('change', () => {
    const value = select.value;
    if (value !== 'low' && value !== 'medium' && value !== 'high') return;
    if (value === state.simplifyLevel) return;
    state = { ...state, simplifyLevel: value };
    emit();
    render();
  });
  simplifyRow.append(simplifyLabel, select);

  root.append(heading, toggle, radiusRow, simplifyRow);

  toggleButton = toggle;
  radiusInput = range;
  radiusValue = output;
  simplifySelect = select;
  render();
}
