import { DEFAULT_POLYGON_STYLE } from '../services/geojson';
import { createColorPicker, type ColorPickerHandle } from './colorPicker';

export interface BucketStyleState {
  fill: string;
  fillOpacity: number;
}

type BucketStyleListener = (state: Readonly<BucketStyleState>) => void;

let state: BucketStyleState = {
  fill: DEFAULT_POLYGON_STYLE.fill,
  fillOpacity: DEFAULT_POLYGON_STYLE.fillOpacity,
};

const listeners = new Set<BucketStyleListener>();

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function emit(): void {
  for (const listener of listeners) listener(state);
}

export function getBucketStyle(): Readonly<BucketStyleState> {
  return state;
}

export function setBucketStyle(partial: Partial<BucketStyleState>): void {
  const nextFill = partial.fill !== undefined ? partial.fill : state.fill;
  const nextOpacity =
    partial.fillOpacity !== undefined ? clamp(partial.fillOpacity, 0, 1) : state.fillOpacity;
  if (nextFill === state.fill && nextOpacity === state.fillOpacity) return;
  state = { fill: nextFill, fillOpacity: nextOpacity };
  emit();
  render();
}

export function subscribeBucketStyle(listener: BucketStyleListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

let fillPicker: ColorPickerHandle | null = null;
let opacityInput: HTMLInputElement | null = null;
let opacityOutput: HTMLOutputElement | null = null;

function render(): void {
  if (fillPicker) fillPicker.setValue(state.fill);
  const percent = Math.round(state.fillOpacity * 100);
  if (opacityInput) opacityInput.value = String(percent);
  if (opacityOutput) opacityOutput.textContent = `${percent}%`;
}

/** Re-render the Bucket Fill controls from current state (used after external style updates). */
export function refreshBucketBar(): void {
  render();
}

/** Build and wire the Bucket Fill settings panel. State persists across hide/show. */
export function initBucketBar(root: HTMLElement): void {
  root.replaceChildren();
  root.classList.add('bucket-section');
  if (!root.classList.contains('panel-section')) root.classList.add('panel-section');
  root.setAttribute('aria-labelledby', 'bucket-heading');

  const heading = document.createElement('h3');
  heading.className = 'panel-heading';
  heading.id = 'bucket-heading';
  heading.textContent = 'Fill';

  const picker = createColorPicker({
    label: 'Color',
    value: state.fill,
    onChange: (hex) => setBucketStyle({ fill: hex }),
  });

  const opacityRow = document.createElement('div');
  opacityRow.className = 'range-row';
  const opacityHead = document.createElement('div');
  opacityHead.className = 'range-head';
  const opacityLabel = document.createElement('label');
  opacityLabel.className = 'style-label';
  opacityLabel.htmlFor = 'bucket-opacity';
  opacityLabel.textContent = 'Opacity';
  const output = document.createElement('output');
  output.className = 'range-value';
  output.htmlFor = 'bucket-opacity';
  const percent = Math.round(state.fillOpacity * 100);
  output.textContent = `${percent}%`;
  opacityHead.append(opacityLabel, output);

  const range = document.createElement('input');
  range.type = 'range';
  range.id = 'bucket-opacity';
  range.className = 'style-range';
  range.min = '0';
  range.max = '100';
  range.step = '1';
  range.value = String(percent);
  range.addEventListener('input', () => {
    const parsed = Number(range.value);
    if (!Number.isFinite(parsed)) return;
    setBucketStyle({ fillOpacity: clamp(parsed, 0, 100) / 100 });
  });
  opacityRow.append(opacityHead, range);

  root.append(heading, picker.element, opacityRow);

  fillPicker = picker;
  opacityInput = range;
  opacityOutput = output;
  render();
}
