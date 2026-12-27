import { isTauri } from '@tauri-apps/api/core';
import { ask, open, save } from '@tauri-apps/plugin-dialog';
import { readTextFile, writeTextFile } from '@tauri-apps/plugin-fs';

export interface FileFilter {
  name: string;
  /** Extensions without a leading dot, used by native dialogs. */
  extensions: string[];
  /** `accept` attribute used by the browser fallback. */
  accept: string;
}

export const PROJECT_OPEN_FILTER: FileFilter = {
  name: 'GIS Editor Project',
  extensions: ['smproj', 'json'],
  accept: '.smproj,.json',
};

export const PROJECT_SAVE_FILTER: FileFilter = {
  name: 'GIS Editor Project',
  extensions: ['smproj'],
  accept: '.smproj',
};

export const GEOJSON_FILTER: FileFilter = {
  name: 'GeoJSON',
  extensions: ['geojson', 'json'],
  accept: '.geojson,.json',
};

export interface PickedTextFile {
  /** Absolute path inside Tauri; null in the browser fallback where no path is exposed. */
  path: string | null;
  name: string;
  text: string;
}

export interface SavedTextFile {
  path: string | null;
  name: string;
}

export interface SaveTextFileOptions {
  title: string;
  defaultName: string;
  /** Initial location for the native dialog; ignored by the browser fallback. */
  defaultPath: string;
  filter: FileFilter;
  content: string;
  /** Retain the browser FSA handle as the current project file (project saves only). */
  retainAsProjectHandle?: boolean;
}

interface FileSystemWritableStreamLike {
  write(data: string): Promise<void>;
  close(): Promise<void>;
  abort?(): Promise<void> | void;
}

interface FileSystemFileHandleLike {
  readonly name: string;
  createWritable(): Promise<FileSystemWritableStreamLike>;
}

interface SaveFilePickerTypeLike {
  description?: string;
  accept: Record<string, string[]>;
}

interface ShowSaveFilePickerOptionsLike {
  suggestedName?: string;
  types?: SaveFilePickerTypeLike[];
}

type ShowSaveFilePickerLike = (
  options?: ShowSaveFilePickerOptionsLike,
) => Promise<FileSystemFileHandleLike>;

interface WindowWithSaveFilePicker {
  showSaveFilePicker?: ShowSaveFilePickerLike;
}

let retainedSaveHandle: FileSystemFileHandleLike | null = null;

export interface ConfirmOptions {
  title: string;
  okLabel: string;
  cancelLabel?: string;
  kind?: 'info' | 'warning' | 'error';
}

export function fileNameFromPath(path: string): string {
  const parts = path.split(/[\\/]/);
  return parts[parts.length - 1] || path;
}

export function fileStem(fileName: string): string {
  const name = fileNameFromPath(fileName);
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(0, dot) : name;
}

export function sanitizeFileName(name: string, fallback: string): string {
  const cleaned = name
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '-')
    .replace(/[. ]+$/g, '')
    .trim();
  return cleaned || fallback;
}

function inTauri(): boolean {
  return isTauri();
}

/** Call-time feature detection so browser test harnesses can stub the picker after load. */
function getShowSaveFilePicker(): ShowSaveFilePickerLike | null {
  const host = window as unknown as WindowWithSaveFilePicker;
  return typeof host.showSaveFilePicker === 'function'
    ? host.showSaveFilePicker.bind(window)
    : null;
}

export function supportsNativeSavePicker(): boolean {
  return inTauri() || getShowSaveFilePicker() !== null;
}

export function hasRetainedSaveHandle(): boolean {
  return retainedSaveHandle !== null;
}

export function clearRetainedSaveHandle(): void {
  retainedSaveHandle = null;
}

function isAbortError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'name' in error &&
    (error as { name?: unknown }).name === 'AbortError'
  );
}

async function writeHandleText(
  handle: FileSystemFileHandleLike,
  content: string,
): Promise<void> {
  const writable = await handle.createWritable();
  try {
    await writable.write(content);
    await writable.close();
  } catch (error) {
    try {
      await writable.abort?.();
    } catch {
      // Preserve the original write/close failure.
    }
    throw error;
  }
}

function buildSavePickerOptions(options: SaveTextFileOptions): ShowSaveFilePickerOptionsLike {
  const extensions = options.filter.extensions.map((extension) =>
    extension.startsWith('.') ? extension : `.${extension}`,
  );
  const mime = extensions.includes('.geojson') ? 'application/geo+json' : 'application/json';
  return {
    suggestedName: options.defaultName,
    types: [
      {
        description: options.filter.name,
        accept: { [mime]: extensions },
      },
    ],
  };
}

/**
 * Native open dialog + fast text read through tauri-plugin-dialog / tauri-plugin-fs.
 * Falls back to an <input type="file"> when the UI runs in a regular browser (npm run dev).
 */
export async function pickTextFile(filter: FileFilter, title: string): Promise<PickedTextFile | null> {
  if (inTauri()) {
    const selected = await open({
      title,
      multiple: false,
      directory: false,
      filters: [{ name: filter.name, extensions: filter.extensions }],
    });
    if (typeof selected !== 'string') return null;
    const text = await readTextFile(selected);
    return { path: selected, name: fileNameFromPath(selected), text };
  }
  return pickTextFileInBrowser(filter);
}

function pickTextFileInBrowser(filter: FileFilter): Promise<PickedTextFile | null> {
  return new Promise((resolve, reject) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = filter.accept;
    input.hidden = true;

    const cleanup = (): void => {
      input.remove();
    };

    input.addEventListener('change', () => {
      const file = input.files?.[0];
      cleanup();
      if (!file) {
        resolve(null);
        return;
      }
      file.text().then(
        (text) => resolve({ path: null, name: file.name, text }),
        (error: unknown) => reject(error instanceof Error ? error : new Error('The selected file could not be read.')),
      );
    });
    input.addEventListener('cancel', () => {
      cleanup();
      resolve(null);
    });

    document.body.appendChild(input);
    input.click();
  });
}

/**
 * Native save dialog + fast text write through tauri-plugin-dialog / tauri-plugin-fs.
 * Falls back to a browser download when not running inside Tauri.
 */
export async function saveTextFile(options: SaveTextFileOptions): Promise<SavedTextFile | null> {
  if (inTauri()) {
    const selected = await save({
      title: options.title,
      defaultPath: options.defaultPath || options.defaultName,
      filters: [{ name: options.filter.name, extensions: options.filter.extensions }],
    });
    if (!selected) return null;

    // Write the exact path returned by the native dialog: tauri-plugin-dialog adds
    // it to the fs runtime scope. The Windows save dialog applies the filter's
    // default extension itself, so appending an extension here could produce a path
    // that the dialog never authorised.
    await writeTextFile(selected, options.content);
    return { path: selected, name: fileNameFromPath(selected) };
  }

  const picker = getShowSaveFilePicker();
  if (picker) {
    let handle: FileSystemFileHandleLike;
    try {
      handle = await picker(buildSavePickerOptions(options));
    } catch (error) {
      if (isAbortError(error)) return null;
      throw error;
    }
    await writeHandleText(handle, options.content);
    if (options.retainAsProjectHandle === true) retainedSaveHandle = handle;
    return { path: null, name: handle.name };
  }

  downloadTextFile(options.content, options.defaultName);
  return { path: null, name: options.defaultName };
}

/** Overwrite the current project file (desktop path or retained browser file handle). */
export async function writeExistingTextFile(
  path: string | null,
  content: string,
): Promise<SavedTextFile> {
  if (inTauri()) {
    if (!path) throw new Error('Saving requires a file path in the desktop app.');
    await writeTextFile(path, content);
    return { path, name: fileNameFromPath(path) };
  }
  if (!retainedSaveHandle) {
    throw new Error('Saving to an existing file is not available in this browser.');
  }
  const handle = retainedSaveHandle;
  await writeHandleText(handle, content);
  return { path: null, name: handle.name };
}

function downloadTextFile(content: string, fileName: string): void {
  const blob = new Blob([content], { type: 'application/json;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = fileName;
  anchor.rel = 'noopener';
  anchor.style.display = 'none';
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => {
    URL.revokeObjectURL(url);
  }, 1000);
}

/** Native confirmation dialog inside Tauri, window.confirm in the browser fallback. */
export async function confirmAction(message: string, options: ConfirmOptions): Promise<boolean> {
  if (inTauri()) {
    return ask(message, {
      title: options.title,
      kind: options.kind ?? 'warning',
      okLabel: options.okLabel,
      cancelLabel: options.cancelLabel ?? 'Cancel',
    });
  }
  return window.confirm(message);
}
