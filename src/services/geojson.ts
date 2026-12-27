import type { Feature, FeatureCollection } from 'geojson';
import { getGeometryKind, normalizeGeometry, type GeometryKind } from './geometryOps';
import type { CameraState, EditorFeature, EditorGeometry, FeatureProps } from '../store/mapStore';

export const PROJECT_FORMAT = 'gis-editor-project';
export const PROJECT_VERSION = 1;

export interface FeatureStyleDefaults {
  stroke: string;
  strokeWidth: number;
  fill: string;
  fillOpacity: number;
}

export const DEFAULT_POLYGON_STYLE: Readonly<FeatureStyleDefaults> = {
  stroke: '#0369a1',
  strokeWidth: 2.5,
  fill: '#38bdf8',
  fillOpacity: 0.35,
};

export const DEFAULT_LINE_STYLE: Readonly<FeatureStyleDefaults> = {
  stroke: '#ea580c',
  strokeWidth: 3,
  fill: '#f97316',
  fillOpacity: 0,
};

export type StyleKind = 'polygon' | 'line';

/** Session-scoped style defaults for newly drawn features (never persisted in project files). */
const defaultStyles: Record<StyleKind, FeatureStyleDefaults> = {
  polygon: { ...DEFAULT_POLYGON_STYLE },
  line: { ...DEFAULT_LINE_STYLE },
};

export function getDefaultStyle(kind: StyleKind): FeatureStyleDefaults {
  return { ...defaultStyles[kind] };
}

export function updateDefaultStyle(kind: StyleKind, patch: Partial<FeatureStyleDefaults>): void {
  const current = defaultStyles[kind];
  defaultStyles[kind] = {
    stroke: patch.stroke !== undefined ? patch.stroke : current.stroke,
    strokeWidth: patch.strokeWidth !== undefined ? patch.strokeWidth : current.strokeWidth,
    fill: patch.fill !== undefined ? patch.fill : current.fill,
    fillOpacity: patch.fillOpacity !== undefined ? patch.fillOpacity : current.fillOpacity,
  };
}

export interface GeoJSONImportResult {
  features: EditorFeature[];
  /** Features that were not polygons/lines or had malformed geometry. */
  skipped: number;
  total: number;
}

export interface ExportedFeatureProps {
  id: string;
  fill: string;
  'fill-opacity': number;
  stroke: string;
  'stroke-width': number;
}

export interface ExportedFeature extends Feature<EditorGeometry, ExportedFeatureProps> {
  id: string;
}

export interface ProjectFile {
  format: typeof PROJECT_FORMAT;
  version: typeof PROJECT_VERSION;
  savedAt: string;
  map: {
    center: [number, number];
    zoom: number;
    bearing: number;
    pitch: number;
  };
  features: FeatureCollection<EditorGeometry, ExportedFeatureProps>;
}

export interface ProjectLoadResult {
  features: EditorFeature[];
  camera: CameraState;
}

type JsonObject = Record<string, unknown>;

const MAX_MERCATOR_LATITUDE = 85.051129;
const MAX_ZOOM = 22;
const MAX_PITCH = 85;
const RESERVED_COLOR_KEYWORDS = new Set([
  'inherit',
  'initial',
  'unset',
  'revert',
  'revert-layer',
  'currentcolor',
  'transparent',
  'none',
]);

function isRecord(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseJson(text: string, label: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new Error(`The ${label} is not valid JSON.`);
  }
}

function isSupportedGeometryType(value: unknown): boolean {
  return value === 'Polygon' || value === 'MultiPolygon' || value === 'LineString' || value === 'MultiLineString';
}

function readStyleProperty(properties: JsonObject, kebabKey: string, camelKey: string): unknown {
  const kebabValue = properties[kebabKey];
  if (kebabValue !== undefined && kebabValue !== null) return kebabValue;
  return properties[camelKey];
}

function toFiniteNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/**
 * MapLibre's color parser accepts hex, rgb/rgba, hsl/hsla (comma syntax), and named
 * CSS colors. Keep imported colors inside that subset so one bad value cannot break
 * the entire data-driven paint expression.
 */
function normalizeColor(value: unknown, fallback: string): string {
  if (typeof value !== 'string') return fallback;
  const candidate = value.trim();
  if (!candidate) return fallback;

  if (/^#(?:[0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(candidate)) return candidate;

  const isFunctional = /^(?:rgb|rgba|hsl|hsla)\(\s*[^()]*,[^()]*\)$/i.test(candidate);
  const cssSupported =
    typeof CSS === 'undefined' || typeof CSS.supports !== 'function' || CSS.supports('color', candidate);

  if (isFunctional) return cssSupported ? candidate : fallback;

  if (/^[a-z]+$/i.test(candidate)) {
    const lower = candidate.toLowerCase();
    if (!RESERVED_COLOR_KEYWORDS.has(lower) && cssSupported) return lower;
  }

  return fallback;
}

/** Convert arbitrary GeoJSON style properties into the editor's typed FeatureProps. */
export function normalizeFeatureProps(
  rawProperties: JsonObject,
  id: string,
  geometryKind: GeometryKind,
): FeatureProps {
  const defaults = geometryKind === 'polygon' ? DEFAULT_POLYGON_STYLE : DEFAULT_LINE_STYLE;

  const stroke = normalizeColor(rawProperties.stroke, defaults.stroke);
  const fill = normalizeColor(rawProperties.fill, defaults.fill);

  const rawStrokeWidth = toFiniteNumber(readStyleProperty(rawProperties, 'stroke-width', 'strokeWidth'));
  const rawFillOpacity = toFiniteNumber(readStyleProperty(rawProperties, 'fill-opacity', 'fillOpacity'));

  return {
    id,
    stroke,
    strokeWidth: rawStrokeWidth === null ? defaults.strokeWidth : Math.max(0, rawStrokeWidth),
    fill,
    fillOpacity: rawFillOpacity === null ? defaults.fillOpacity : clamp(rawFillOpacity, 0, 1),
  };
}

/** Convert internal FeatureProps into the exact GeoJSON properties written on export. */
export function toExportedProperties(props: FeatureProps): ExportedFeatureProps {
  return {
    id: props.id,
    fill: props.fill,
    'fill-opacity': props.fillOpacity,
    stroke: props.stroke,
    'stroke-width': props.strokeWidth,
  };
}

let idCounter = 0;

/** Generate a UUID-like id for newly drawn features. */
export function createFeatureId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  idCounter += 1;
  return `feature-${Date.now().toString(36)}-${idCounter.toString(36)}`;
}

function readOriginalId(rawFeature: JsonObject, rawProperties: JsonObject): string | null {
  const candidates = [rawFeature.id, rawProperties.id];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim() !== '') return candidate.trim();
    if (typeof candidate === 'number' && Number.isFinite(candidate)) return String(candidate);
  }
  return null;
}

function uniqueFeatureId(preferred: string | null, usedIds: ReadonlySet<string>): string {
  if (preferred && !usedIds.has(preferred)) return preferred;
  let id = createFeatureId();
  while (usedIds.has(id)) id = createFeatureId();
  return id;
}

function parseFeatureList(rawFeatures: readonly unknown[], existingIds: ReadonlySet<string>): GeoJSONImportResult {
  const usedIds = new Set(existingIds);
  const features: EditorFeature[] = [];
  let skipped = 0;

  for (const raw of rawFeatures) {
    if (!isRecord(raw) || raw.type !== 'Feature') {
      skipped += 1;
      continue;
    }

    const geometry = normalizeGeometry(raw.geometry);
    if (!geometry) {
      skipped += 1;
      continue;
    }

    const rawProperties = isRecord(raw.properties) ? raw.properties : {};
    const preferredId = readOriginalId(raw, rawProperties);
    const id = uniqueFeatureId(preferredId, usedIds);
    usedIds.add(id);

    const properties = normalizeFeatureProps(rawProperties, id, getGeometryKind(geometry));
    features.push({ type: 'Feature', id, geometry, properties });
  }

  return { features, skipped, total: rawFeatures.length };
}

/** Extract the feature list from any GeoJSON object we accept on import. */
function readGeoJSONFeatureList(parsed: unknown): readonly unknown[] {
  if (isRecord(parsed)) {
    if (parsed.type === 'FeatureCollection') {
      if (!Array.isArray(parsed.features)) {
        throw new Error('GeoJSON FeatureCollection must contain a "features" array.');
      }
      return parsed.features;
    }
    if (parsed.type === 'Feature') return [parsed];
    if (isSupportedGeometryType(parsed.type) && 'coordinates' in parsed) {
      return [{ type: 'Feature', geometry: parsed, properties: {} }];
    }
  }
  throw new Error('Unsupported GeoJSON. Expected a FeatureCollection or Feature with polygon or line geometry.');
}

/**
 * Parse GeoJSON text for merging into the current project. Polygons and lines are
 * normalized; unsupported features (points, geometry collections, invalid shapes)
 * are skipped and counted. Throws a user-facing Error when nothing can be imported.
 */
export function parseGeoJSONForImport(
  text: string,
  existingIds: ReadonlySet<string> = new Set<string>(),
): GeoJSONImportResult {
  const parsed = parseJson(text, 'GeoJSON file');
  const rawFeatures = readGeoJSONFeatureList(parsed);
  const result = parseFeatureList(rawFeatures, existingIds);

  if (result.features.length === 0) {
    if (result.skipped > 0) {
      throw new Error(
        `No polygons or lines found in this GeoJSON file (${result.skipped} unsupported feature${result.skipped === 1 ? '' : 's'} skipped).`,
      );
    }
    throw new Error('This GeoJSON file does not contain any features.');
  }

  return result;
}

export function toExportedFeature(feature: EditorFeature): ExportedFeature {
  return {
    type: 'Feature',
    id: feature.properties.id,
    geometry: feature.geometry,
    properties: toExportedProperties(feature.properties),
  };
}

export function buildFeatureCollection(
  features: readonly EditorFeature[],
): FeatureCollection<EditorGeometry, ExportedFeatureProps> {
  return {
    type: 'FeatureCollection',
    features: features.map(toExportedFeature),
  };
}

/** Serialize editor features as a standard GeoJSON FeatureCollection. */
export function serializeGeoJSON(features: readonly EditorFeature[]): string {
  return `${JSON.stringify(buildFeatureCollection(features), null, 2)}\n`;
}

/** Serialize the internal project file, including camera state and feature styles. */
export function serializeProject(
  features: readonly EditorFeature[],
  camera: CameraState,
  savedAt: Date = new Date(),
): string {
  const project: ProjectFile = {
    format: PROJECT_FORMAT,
    version: PROJECT_VERSION,
    savedAt: savedAt.toISOString(),
    map: {
      center: [camera.center[0], camera.center[1]],
      zoom: camera.zoom,
      bearing: camera.bearing,
      pitch: camera.pitch,
    },
    features: buildFeatureCollection(features),
  };
  return `${JSON.stringify(project, null, 2)}\n`;
}

function parseProjectCamera(rawMap: unknown): CameraState {
  if (!isRecord(rawMap)) throw new Error('Project file is missing its map camera.');

  const center = rawMap.center;
  const zoom = rawMap.zoom;
  const bearing = rawMap.bearing ?? 0;
  const pitch = rawMap.pitch ?? 0;

  if (
    !Array.isArray(center) ||
    center.length !== 2 ||
    typeof center[0] !== 'number' ||
    typeof center[1] !== 'number' ||
    !Number.isFinite(center[0]) ||
    !Number.isFinite(center[1]) ||
    typeof zoom !== 'number' ||
    !Number.isFinite(zoom) ||
    typeof bearing !== 'number' ||
    !Number.isFinite(bearing) ||
    typeof pitch !== 'number' ||
    !Number.isFinite(pitch)
  ) {
    throw new Error('Project file has an invalid map camera.');
  }

  const [lng, lat] = center as [number, number];
  if (
    lng < -180 ||
    lng > 180 ||
    lat < -MAX_MERCATOR_LATITUDE ||
    lat > MAX_MERCATOR_LATITUDE ||
    zoom < 0 ||
    zoom > MAX_ZOOM ||
    pitch < 0 ||
    pitch > MAX_PITCH
  ) {
    throw new Error('Project file has an invalid map camera.');
  }

  const normalizedBearing = ((((bearing + 180) % 360) + 360) % 360) - 180;
  return {
    center: [lng, lat],
    zoom,
    bearing: normalizedBearing,
    pitch,
  };
}

/**
 * Parse an internal project file. Throws a user-facing Error for GeoJSON files,
 * other JSON documents, unsupported versions, corrupt cameras, or invalid features.
 */
export function parseProject(text: string): ProjectLoadResult {
  const parsed = parseJson(text, 'project file');
  if (!isRecord(parsed)) throw new Error('This is not a GIS Editor project file.');

  if (parsed.type === 'FeatureCollection' || parsed.type === 'Feature') {
    throw new Error('This is a GeoJSON file, not a project file. Use Import GeoJSON to add it to the current project.');
  }

  if (parsed.format !== PROJECT_FORMAT) {
    throw new Error('This is not a GIS Editor project file (.smproj).');
  }

  if (parsed.version !== PROJECT_VERSION) {
    throw new Error(`Unsupported project file version: ${String(parsed.version ?? 'unknown')}.`);
  }

  const camera = parseProjectCamera(parsed.map);
  const featureCollection = parsed.features;

  if (
    !isRecord(featureCollection) ||
    featureCollection.type !== 'FeatureCollection' ||
    !Array.isArray(featureCollection.features)
  ) {
    throw new Error('Project file is missing valid feature data.');
  }

  const parsedFeatures = parseFeatureList(featureCollection.features, new Set<string>());
  if (parsedFeatures.skipped > 0) {
    throw new Error('Project file contains invalid or unsupported features.');
  }

  return { features: parsedFeatures.features, camera };
}
