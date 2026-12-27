export interface ColorPickerOptions {
  label: string;
  value: string;
  onChange: (hex: string) => void;
  onBeginChange?: () => void;
  onEndChange?: () => void;
}

export interface ColorPickerHandle {
  readonly element: HTMLElement;
  setValue(value: string, options?: { emit?: boolean }): void;
  getValue(): string;
  setDisabled(disabled: boolean): void;
}

export const COLOR_SWATCHES: readonly string[] = [
  '#ef4444',
  '#f97316',
  '#f59e0b',
  '#84cc16',
  '#22c55e',
  '#14b8a6',
  '#0ea5e9',
  '#2563eb',
  '#6366f1',
  '#a855f7',
  '#ec4899',
  '#334155',
];

/** Accept #rgb / #rrggbb with or without a leading # and return lowercase #rrggbb. */
export function normalizeHexColor(value: string): string | null {
  const trimmed = value.trim();
  const hex = trimmed.startsWith('#') ? trimmed.slice(1) : trimmed;
  if (/^[0-9a-f]{3}$/i.test(hex)) {
    return `#${hex[0]}${hex[0]}${hex[1]}${hex[1]}${hex[2]}${hex[2]}`.toLowerCase();
  }
  if (/^[0-9a-f]{6}$/i.test(hex)) return `#${hex.toLowerCase()}`;
  return null;
}

interface RgbColor {
  r: number;
  g: number;
  b: number;
}

let colorParseContext: CanvasRenderingContext2D | null | undefined;

function clampChannel(value: number): number {
  return Math.max(0, Math.min(255, Math.round(value)));
}

function parseHexChannels(value: string): RgbColor | null {
  const trimmed = value.trim();
  const hex = trimmed.startsWith('#') ? trimmed.slice(1) : trimmed;
  if (!/^[0-9a-f]+$/i.test(hex)) return null;
  let r: string;
  let g: string;
  let b: string;
  if (hex.length === 3 || hex.length === 4) {
    r = `${hex[0]}${hex[0]}`;
    g = `${hex[1]}${hex[1]}`;
    b = `${hex[2]}${hex[2]}`;
  } else if (hex.length === 6 || hex.length === 8) {
    r = hex.slice(0, 2);
    g = hex.slice(2, 4);
    b = hex.slice(4, 6);
  } else {
    return null;
  }
  return { r: parseInt(r, 16), g: parseInt(g, 16), b: parseInt(b, 16) };
}

function rgbToHex(color: RgbColor): string {
  const toHex = (channel: number): string => clampChannel(channel).toString(16).padStart(2, '0');
  return `#${toHex(color.r)}${toHex(color.g)}${toHex(color.b)}`;
}

function getColorParseContext(): CanvasRenderingContext2D | null {
  if (colorParseContext !== undefined) return colorParseContext;
  if (typeof document === 'undefined') {
    colorParseContext = null;
    return null;
  }
  try {
    const canvas = document.createElement('canvas');
    canvas.width = 1;
    canvas.height = 1;
    colorParseContext = canvas.getContext('2d');
  } catch {
    colorParseContext = null;
  }
  return colorParseContext;
}

/**
 * Convert any CSS color accepted by import normalization (named, rgb()/rgba(),
 * hsl()/hsla(), 3/4/6/8-digit hex) into a picker-friendly #rrggbb. Alpha is
 * ignored for the RGB preview; the stored style string is left untouched.
 */
export function cssColorToHex(value: string): string | null {
  const direct = parseHexChannels(value);
  if (direct) return rgbToHex(direct);

  const context = getColorParseContext();
  if (!context) return null;
  try {
    // Two sentinels distinguish a parsed value from the canvas ignoring an invalid color.
    context.fillStyle = '#010203';
    context.fillStyle = value;
    const first = String(context.fillStyle);
    context.fillStyle = '#040506';
    context.fillStyle = value;
    const second = String(context.fillStyle);
    if (first !== second) return null;

    const hex = parseHexChannels(first);
    if (hex) return rgbToHex(hex);
    const match = first.match(/^rgba?\(\s*([0-9.]+)(?:\s*,\s*|\s+)([0-9.]+)(?:\s*,\s*|\s+)([0-9.]+)/i);
    if (!match) return null;
    const r = Number(match[1]);
    const g = Number(match[2]);
    const b = Number(match[3]);
    if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b)) return null;
    return rgbToHex({ r, g, b });
  } catch {
    return null;
  }
}

function toPickerHex(value: string): string | null {
  return normalizeHexColor(value) ?? cssColorToHex(value);
}

export function createColorPicker(options: ColorPickerOptions): ColorPickerHandle {
  const initial = toPickerHex(options.value) ?? '#2563eb';
  let current = initial;
  let lastValid = initial;

  const element = document.createElement('div');
  element.className = 'color-picker';

  const head = document.createElement('div');
  head.className = 'picker-head';

  const label = document.createElement('span');
  label.className = 'style-label';
  label.textContent = options.label;

  const native = document.createElement('input');
  native.type = 'color';
  native.className = 'color-native';
  native.value = initial;
  native.setAttribute('aria-label', `${options.label} color`);

  const hex = document.createElement('input');
  hex.type = 'text';
  hex.className = 'color-hex';
  hex.value = initial;
  hex.maxLength = 7;
  hex.spellcheck = false;
  hex.autocomplete = 'off';
  hex.setAttribute('aria-label', `${options.label} HEX color`);

  head.append(label, native, hex);

  const swatches = document.createElement('div');
  swatches.className = 'color-swatches';
  swatches.setAttribute('role', 'group');
  swatches.setAttribute('aria-label', `${options.label} presets`);

  const swatchButtons: HTMLButtonElement[] = [];
  for (const color of COLOR_SWATCHES) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'color-swatch';
    button.dataset.color = color;
    button.style.backgroundColor = color;
    button.title = color;
    button.setAttribute('aria-label', color);
    button.addEventListener('click', () => {
      applyColor(color, true, true);
    });
    swatchButtons.push(button);
    swatches.appendChild(button);
  }

  element.append(head, swatches);

  const updateSwatchState = (): void => {
    for (const button of swatchButtons) {
      button.classList.toggle('is-active', button.dataset.color === current);
    }
  };

  const applyColor = (normalized: string, updateHex: boolean, notify: boolean): void => {
    const previous = current;
    current = normalized;
    lastValid = normalized;
    if (native.value !== normalized) native.value = normalized;
    if (updateHex && document.activeElement !== hex && hex.value !== normalized) {
      hex.value = normalized;
      hex.classList.remove('is-invalid');
    }
    updateSwatchState();
    if (notify && normalized !== previous) options.onChange(normalized);
  };

  native.addEventListener('focus', () => {
    options.onBeginChange?.();
  });
  native.addEventListener('change', () => {
    options.onEndChange?.();
  });
  native.addEventListener('blur', () => {
    options.onEndChange?.();
  });
  native.addEventListener('input', () => {
    const normalized = normalizeHexColor(native.value);
    if (!normalized) return;
    hex.classList.remove('is-invalid');
    applyColor(normalized, true, true);
  });

  hex.addEventListener('focus', () => {
    options.onBeginChange?.();
  });
  hex.addEventListener('input', () => {
    const normalized = normalizeHexColor(hex.value);
    if (!normalized) {
      hex.classList.add('is-invalid');
      return;
    }
    hex.classList.remove('is-invalid');
    const previous = current;
    if (normalized === previous) return;
    current = normalized;
    lastValid = normalized;
    if (native.value !== normalized) native.value = normalized;
    updateSwatchState();
    options.onChange(normalized);
  });

  const revertInvalidHex = (): void => {
    const normalized = normalizeHexColor(hex.value);
    if (normalized === null) {
      hex.value = lastValid;
    } else {
      hex.value = current;
    }
    hex.classList.remove('is-invalid');
  };

  hex.addEventListener('blur', () => {
    revertInvalidHex();
    options.onEndChange?.();
  });
  hex.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      revertInvalidHex();
      options.onEndChange?.();
    }
  });

  updateSwatchState();

  return {
    element,
    getValue(): string {
      return current;
    },
    setValue(value: string, setOptions?: { emit?: boolean }): void {
      const normalized = toPickerHex(value);
      if (!normalized) return;
      current = normalized;
      lastValid = normalized;
      if (native.value !== normalized) native.value = normalized;
      // Never fight the user while they are typing in the HEX field.
      if (document.activeElement !== hex) {
        if (hex.value !== normalized) hex.value = normalized;
        hex.classList.remove('is-invalid');
      }
      updateSwatchState();
      if (setOptions?.emit === true) options.onChange(normalized);
    },
    setDisabled(disabled: boolean): void {
      native.disabled = disabled;
      hex.disabled = disabled;
      for (const button of swatchButtons) button.disabled = disabled;
      element.classList.toggle('is-disabled', disabled);
    },
  };
}
