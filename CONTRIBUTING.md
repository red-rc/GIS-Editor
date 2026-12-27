# Contributing to GIS Editor

Thanks for your interest in improving GIS Editor! This document explains how to
set up the project, the checks we expect before a pull request, and the
architecture rules that keep the editor small and predictable.

By participating in this project you agree to follow our
[Code of Conduct](CODE_OF_CONDUCT.md).

## Ways to contribute

- Report bugs or request features by opening an issue. Include your operating
  system, browser or Tauri version, exact steps to reproduce, what you expected,
  and what happened instead. Screenshots or a small GeoJSON sample help a lot.
- Improve documentation, icons, or UI polish.
- Fix bugs or implement features. For larger changes, open an issue first so we
  can agree on the approach before you invest time.

## Development setup

Prerequisites:

- Node.js ^20.19.0 or >=22.12.0 (`.nvmrc` pins 22 for version managers) and npm.
- For desktop work only: Rust stable, the MSVC Build Tools on Windows, and
  WebView2 (preinstalled on current Windows 10/11). See the
  [Tauri prerequisites](https://v2.tauri.app/start/prerequisites/).

```bash
npm install
npm run dev          # browser dev server at http://localhost:1420
npm run tauri dev    # desktop app (starts Vite for you)
```

## Checks to run before opening a pull request

Run the same checks locally:

```bash
npm run typecheck    # TypeScript, strict mode with noUnusedLocals/Parameters
npm run build        # tsc + Vite production build into dist/
cargo check          # Rust/Tauri side; run inside src-tauri/
```

On Windows, `cargo check` from the repository root works as
`cargo check --manifest-path src-tauri/Cargo.toml` or after `cd src-tauri`.
The first Rust build downloads and compiles crates and can take several minutes.
Never commit `node_modules/`, `dist/`, `src-tauri/target/`, or generated
`src-tauri/gen/` output.

### Tests

The repository currently has **no committed test suite**, so CI and pull request
checks rely on `npm run typecheck`, `npm run build`, and `cargo check`, plus
manual verification in the browser. A temporary external browser smoke-test
harness was used during development against the dev-only `window.__gisEditor`
hook (`map`, `store`, `toolManager`) exposed by `src/main.ts` in dev builds; it
is not part of the repository. If you add tests, keep them self-contained and
document how to run them here. For any behavior change, describe in your pull
request how you verified it manually.

## Architecture and code style rules

These rules are load-bearing; please follow them rather than working around
them.

1. **Central store owns project state.** `src/store/mapStore.ts` is the single
   source of truth for features, camera, selection, file state, and undo/redo
   history. Tools and UI mutate it through `MapStore` methods
   (`addFeatures`, `setFeatures`, `beginHistoryTransaction` /
   `endHistoryTransaction`, etc.) and subscribe to it for updates. Do not keep a
   second mutable copy of feature data in a tool or DOM module.
2. **Every editable feature carries `FeatureProps`.** The contract is
   `{ id, stroke, strokeWidth, fill, fillOpacity }`. Geometry types are limited
   to `Polygon`, `MultiPolygon`, `LineString`, and `MultiLineString`. Selection
   ids (`selectedFeatureId`, `selectedFeatureIds`) are transient and must never
   be written to project files or GeoJSON exports.
3. **Tools are isolated strategies.** Each tool implements the `Tool` contract
   in `src/tools/types.ts` (`definition`, `onActivate`, `onDeactivate`, optional
   mouse/key handlers, `cancelInProgress`) and is registered in
   `src/tools/index.ts`. `ToolManager` forwards map and keyboard events; it
   never calls `preventDefault` on map events so MapLibre pan/zoom keep working.
   Tools must not import each other's internals; shared helpers belong in
   `toolUtils.ts` or `spatialIndex.ts`.
4. **Permanent MapLibre sources and layers only.** `MapView`
   (`src/map/mapView.ts`) creates the five sources and their layers once on
   style load (`static-features`, `selection-overlay`, `active-feature`,
   `cursor-overlay`, `edit-overlay`). Handlers and tools must **never** call
   `map.addSource`, `map.addLayer`, or `map.removeSource`/`map.removeLayer`;
   they update transient visuals through the `MapOverlay` methods
   (`setActiveFeature`, `setMultiSelection`, `setCursorOverlay`,
   `setEditOverlay`), which only call `setData`. Layer and source ids live in
   `src/map/featureLayerIds.ts`.
5. **Geometry libraries stay behind `geometryOps`.** All Turf and Mapshaper
   usage lives in `src/services/geometryOps.ts` (and GeoJSON parsing/serializing
   in `src/services/geojson.ts`). Tools and UI call those service functions and
   never import `@turf/*` or `mapshaper` directly. Mapshaper is loaded lazily as
   a separate chunk; operations must degrade gracefully to their Turf fallback
   when it is unavailable. Keep the area/shape-conservation checks in place when
   touching split, union, simplify, or adjacency code.
6. **File access goes through `fileService`.** Tauri native dialogs/FS and the
   browser File System Access / download fallbacks are implemented in
   `src/services/fileService.ts`; feature code calls that module so both runtimes
   keep working.
7. **English-only UI.** All labels, tooltips, notifications, and errors shown to
   users are in English. Use the existing UI modules (`src/ui/*`) and toast
   helper instead of ad-hoc DOM code.
8. **Keep the browser build working.** The app is both a Tauri desktop app and a
   static web app deployed to Cloudflare Pages. Do not change Vite's `base` or
   add Node-only assumptions to frontend code; guard Tauri-only behavior with
   `isTauri()` from `fileService`.

Style conventions:

- Strict TypeScript (`strict`, `noUnusedLocals`, `noUnusedParameters`,
  `noUncheckedIndexedAccess`). Avoid `any`; prefer `unknown` plus narrowing.
- Vanilla TypeScript and direct DOM APIs; do not add a UI framework.
- Match the existing formatting (2 spaces, single quotes, semicolons, trailing
  commas) and keep comments focused on "why".
- Keep changes small and scoped. Do not reformat untouched code in the same
  pull request.

## Pull request process

1. Fork the repository and create a branch from `main` (for example
   `fix/cut-tool-holes` or `feat/measure-tool`).
2. Make your change, run `npm run typecheck`, `npm run build`, and
   `cargo check` if you touched Rust or Tauri configuration.
3. Update `README.md` when user-visible behavior, shortcuts, or setup steps
   change.
4. Open a pull request against `main` with a clear description: what changed,
   why, how you tested it, and any known limitations. Link related issues.
5. Keep pull requests focused on one concern. Be responsive to review comments;
   maintainers may ask for changes before merging.

## License

By contributing, you agree that your contributions are licensed under the
[MIT License](LICENSE).
