/**
 * Permanent MapLibre source/layer ids owned by MapView. Shared so tools can query
 * the existing rendered layers without importing the MapView runtime module.
 */
export const STATIC_SOURCE_ID = 'static-features';
export const SELECTION_SOURCE_ID = 'selection-overlay';
export const ACTIVE_SOURCE_ID = 'active-feature';
export const CURSOR_SOURCE_ID = 'cursor-overlay';
export const EDIT_SOURCE_ID = 'edit-overlay';

export const STATIC_FILL_LAYER_ID = 'static-features-fill';
export const STATIC_LINE_LAYER_ID = 'static-features-line';
export const SELECTION_FILL_LAYER_ID = 'selection-overlay-fill';
export const SELECTION_LINE_LAYER_ID = 'selection-overlay-line';
export const ACTIVE_HALO_LAYER_ID = 'active-feature-halo';
export const ACTIVE_FILL_LAYER_ID = 'active-feature-fill';
export const ACTIVE_LINE_LAYER_ID = 'active-feature-line';
export const CURSOR_DASHED_LAYER_ID = 'cursor-overlay-line-dashed';
export const CURSOR_SOLID_LAYER_ID = 'cursor-overlay-line-solid';
export const CURSOR_POINT_LAYER_ID = 'cursor-overlay-points';
export const EDIT_BRUSH_FILL_LAYER_ID = 'edit-overlay-brush-fill';
export const EDIT_BRUSH_LINE_LAYER_ID = 'edit-overlay-brush-line';
export const EDIT_VERTEX_LAYER_ID = 'edit-overlay-vertices';
export const EDIT_PHANTOM_LAYER_ID = 'edit-overlay-phantoms';
export const EDIT_HIGHLIGHT_LAYER_ID = 'edit-overlay-highlight';

/** Static layers queried to narrow eraser hover candidates before exact geometry tests. */
export const STATIC_FEATURE_HIT_LAYERS: readonly string[] = [STATIC_FILL_LAYER_ID, STATIC_LINE_LAYER_ID];

/** Static + active layers queried to narrow edit/pan feature hit candidates (zero-width lines included). */
export const ALL_FEATURE_HIT_LAYERS: readonly string[] = [
  STATIC_FILL_LAYER_ID,
  STATIC_LINE_LAYER_ID,
  ACTIVE_FILL_LAYER_ID,
  ACTIVE_LINE_LAYER_ID,
];
