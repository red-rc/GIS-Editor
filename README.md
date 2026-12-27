# GIS Editor

A lightweight, open-source vector map editor for the desktop and the browser.
Draw and edit polygons and lines on an OpenStreetMap basemap, fix shared
boundaries, fill enclosed areas, style features, and save or export your work as
GeoJSON—all in a small Vanilla TypeScript app built with Tauri v2 and MapLibre
GL JS.

IMPORTANT: this product has been generated entirely by AI.

[Live demo](https://gis-editor-xlt.pages.dev/) · [Contributing](CONTRIBUTING.md) · [Code of Conduct](CODE_OF_CONDUCT.md) · [License](LICENSE)

> **Live demo:** <https://gis-editor-xlt.pages.dev/> — the browser build hosted on
> Cloudflare Pages (see [Deploying to Cloudflare Pages](#deploying-to-cloudflare-pages)).

## Screenshots

Full-resolution screenshots of GIS Editor in action. See
[`docs/screenshots/README.md`](docs/screenshots/README.md) for the file list
and tips on updating them.

### Main window

![GIS Editor main window](docs/screenshots/main-window.png)

*The editor on launch: Pan & Select active, the tool rail on the left, and the
inspector with style defaults and project overview on the right.*

### Edit Vertices

![Edit Vertices tool](docs/screenshots/edit-vertices.png)

*Editing a selected polygon with vertex handles and midpoint phantoms; the
inspector shows its style and a 3,256.10 km² selected-area readout.*

### Brush selection

![Brush selection](docs/screenshots/brush-selection.png)

*Brush selection touching three polygons (highlighted in amber), with brush
radius and simplification controls and the combined selected area in the
inspector.*

### Bucket Fill

![Bucket Fill](docs/screenshots/bucket-fill.png)

*Bucket Fill creating a new red polygon inside an enclosed gap between two blue
polygons, using the fill color and opacity set in the inspector.*

## Features

- **Draw & edit** polygons and lines with vertex snapping, midpoint insertion,
  vertex dragging, and whole-object dragging.
- **Freehand drawing** that turns a stroke into a polygon (release near the
  start) or a line.
- **Cut / Split** polygons and lines with a drawn cut line.
- **Eraser** for deleting whole features with hover highlighting.
- **Edit Vertices** with **Ctrl+click multi-selection**, a **brush selection**
  mode, and right-click actions: **Union**, **Simplify**, **Fix adjacency**, and
  **Delete selected**.
- **Fix adjacency** cleans up near-coincident borders between touching
  polygons so they line up.
- **Bucket Fill** creates a new polygon inside an enclosed area or restyles the
  topmost polygon under the cursor.
- **Styling inspector** for stroke, stroke width, fill, and fill opacity, plus a
  selected-area readout (km²) for polygons.
- **Undo / redo** history (last 20 steps) with gesture-aware batching.
- **Project files** (`.smproj`) save features, styles, and camera view.
- **GeoJSON import and export** merges polygons/lines into the current map and
  exports styled features as a `FeatureCollection`.
- **Works in Tauri v2** (native file dialogs and filesystem access) and in the
  **browser** (File System Access API with a download fallback).
- **English-only UI** with an accessible toolbar, inspector, and toast
  notifications.

## Tech stack

| Layer | Technology |
| --- | --- |
| Desktop shell | [Tauri v2](https://v2.tauri.app/) (`tauri-plugin-dialog`, `tauri-plugin-fs`) |
| Frontend | Vanilla TypeScript, HTML, CSS |
| Build tool | [Vite](https://vite.dev/) |
| Map rendering | [MapLibre GL JS](https://maplibre.org/) with an OpenStreetMap raster basemap |
| Geometry operations | [Turf.js](https://turfjs.org/) and [Mapshaper](https://mapshaper.org/) (isolated in `geometryOps`) |

## Prerequisites

**For browser-only development** you only need:

- **Node.js ^20.19.0 or >=22.12.0** and npm. `.nvmrc` pins Node 22 for version managers.
- A Chromium-based browser (Chrome or Edge) is recommended for saving files
  directly to disk. Firefox and Safari fall back to downloading the file.

**For the desktop app with Tauri** you also need:

- **Rust stable** (install via [rustup](https://rustup.rs/)).
- **Windows:** Microsoft C++ Build Tools (Desktop development with C++) and
  WebView2 (preinstalled on current Windows 10/11). See the
  [Tauri prerequisites](https://v2.tauri.app/start/prerequisites/).
- **macOS:** Xcode Command Line Tools.
- **Linux:** WebKitGTK and the other packages listed in the Tauri prerequisites
  for your distribution.

The first Rust build downloads and compiles many crates and can take several
minutes. Build output in `src-tauri/target/` is not tracked by git.

## Getting started

```bash
# 1. Install dependencies
npm install

# 2. Start the browser dev server
npm run dev
```

Open <http://localhost:1420> in your browser.

> **Saving from the browser:** Save Project uses the File System Access API in
> Chrome and Edge to write straight back to the file you picked. In Firefox and
> Safari (and as a general fallback) the file is downloaded to your Downloads
> folder instead.

### Available scripts

| Command | What it does |
| --- | --- |
| `npm run dev` | Starts the Vite dev server on <http://localhost:1420> |
| `npm run typecheck` | Runs the TypeScript compiler (`tsc`) with no output |
| `npm run build` | Type-checks and builds the production site into `dist/` |
| `npm run preview` | Serves the production build locally for a final check |
| `npm run tauri dev` | Runs the desktop app (starts Vite automatically) |
| `npm run tauri build` | Builds desktop installers/bundles under `src-tauri/target/release/bundle/` |
| `cargo check` | Type-checks the Rust side (run in `src-tauri/`, or with `--manifest-path src-tauri/Cargo.toml`) |

## Project structure

```text
GIS Editor/
├─ index.html                 # App shell: top bar, toolbar, inspector, map container
├─ package.json               # Scripts and dependencies
├─ package-lock.json          # Locked npm dependency tree
├─ tsconfig.json              # Strict TypeScript configuration
├─ vite.config.ts             # Vite config (dev port 1420, ES2022 build)
├─ .nvmrc                     # Node version hint (22)
├─ src/
│  ├─ main.ts                 # Boot, project/menu actions, shortcuts, chrome sync
│  ├─ icons.ts                # Inline SVG icon set
│  ├─ styles.css              # Application styles
│  ├─ map/
│  │  ├─ mapView.ts           # MapLibre map, permanent sources/layers, overlays
│  │  └─ featureLayerIds.ts   # Shared source/layer id constants
│  ├─ services/
│  │  ├─ fileService.ts       # Tauri dialogs/FS + browser save/open fallbacks
│  │  ├─ geojson.ts           # Project (.smproj) and GeoJSON parse/serialize
│  │  └─ geometryOps.ts       # All Turf/Mapshaper geometry operations
│  ├─ store/
│  │  └─ mapStore.ts          # Central store: features, camera, selection, history
│  ├─ tools/
│  │  ├─ types.ts             # Tool contract, ToolContext, MapOverlay
│  │  ├─ toolManager.ts       # Active tool lifecycle and event routing
│  │  ├─ index.ts             # Toolbar catalog and registered tools
│  │  ├─ toolUtils.ts         # Shared feature/hit-test/projection helpers
│  │  ├─ spatialIndex.ts      # Bounds and vertex lookup accelerators
│  │  └─ *Tool.ts             # pan, draw, freehand, eraser, edit, cut, bucket
│  └─ ui/
│     ├─ stylePanel.ts        # Inspector style controls and area readout
│     ├─ brushBar.ts          # Brush selection and simplification controls
│     ├─ bucketBar.ts         # Bucket fill color/opacity controls
│     ├─ colorPicker.ts       # Color input with presets
│     ├─ objectMenu.ts        # Right-click context menu
│     └─ toast.ts             # Notification toasts
├─ src-tauri/
│  ├─ Cargo.toml / Cargo.lock # Rust crate and locked dependencies
│  ├─ build.rs                # Tauri build script
│  ├─ tauri.conf.json         # Window, bundle, and dev/build commands
│  ├─ capabilities/default.json # Native dialog and FS permissions
│  ├─ icons/                  # App icons (tracked)
│  ├─ app-icon.svg            # Source app icon
│  └─ src/{main.rs,lib.rs}    # Tauri entry point and plugin setup
├─ docs/screenshots/          # README screenshots (PNG) and screenshot guide
├─ CONTRIBUTING.md
├─ CODE_OF_CONDUCT.md
└─ LICENSE
```

## Architecture overview

- **Central store (`src/store/mapStore.ts`).** All project state lives in one
  `MapStore`: features, camera, primary/multi selection, file path and dirty
  flag, and undo/redo history (last 20 feature snapshots with gesture
  transactions). `MapView`, the chrome, and the tools subscribe to it.
- **Tools as isolated strategies (`src/tools/`).** Each tool implements the
  `Tool` interface and is registered in `tools/index.ts`. `ToolManager` routes
  map mouse events and `Enter` / `Escape` / `Backspace` to the active tool;
  tools mutate state only through `ToolContext.store` and draw transient
  feedback through `ToolContext.overlay`.
- **Permanent MapLibre sources and layers (`src/map/mapView.ts`).** Five sources
  (`static-features`, `selection-overlay`, `active-feature`, `cursor-overlay`,
  `edit-overlay`) and their layers are created once when the map style loads.
  Tools never call `addSource`/`addLayer`; they only update overlay data via
  `MapOverlay` methods, and `MapView` applies incremental `setData` diffs when
  the feature order allows it.
- **Geometry isolation (`src/services/geometryOps.ts`).** All Turf and Mapshaper
  calls live in this service. Mapshaper is imported lazily as its own chunk and
  operations fall back to Turf when it is unavailable. Split, union, simplify,
  and adjacency operations validate area/shape conservation before committing
  results.
- **Shared feature contract.** Every editable feature has
  `properties: { id, stroke, strokeWidth, fill, fillOpacity }` and a `Polygon`,
  `MultiPolygon`, `LineString`, or `MultiLineString` geometry.
- **Dual runtime (`src/services/fileService.ts`).** Native dialogs and filesystem
  access use Tauri plugins inside the desktop app; in the browser the same
  functions use the File System Access API, file inputs, and download fallbacks.
- **English-only UI.** All user-facing text is in English and lives in the UI
  modules, inspector, or tool definitions.

## Using GIS Editor

The vertical toolbar on the left switches tools. The active tool's name and hint
are shown in the **Active tool** section of the inspector, and available tools
also have single-key shortcuts. The **Inspector** on the right shows style
controls, brush/fill options, and a project overview (feature/polygon/line
counts, basemap, and camera).

### Tools

| Tool | Shortcut | How it works |
| --- | --- | --- |
| **Pan & Select** | `V` | Drag to pan, scroll to zoom, click a feature to select it. |
| **Draw Polygon / Line** | `P` | Click to place vertices. Click the first vertex to close a polygon; press `Enter`, `Esc`, or double-click to finish an open line. `Backspace` removes the last vertex. |
| **Freehand Draw** | `F` | Drag to sketch. Release near the starting point to close a polygon; release elsewhere to save a line. |
| **Eraser** | `X` | Hover to highlight a feature, then click to delete the whole feature. |
| **Edit Vertices** | `E` | Click a feature to edit it. Drag vertices or the whole object; click an edge midpoint to add a vertex; right-click a vertex or feature for actions. **Ctrl+click** adds/removes features from the selection. With multiple polygons selected, right-click to **Union**, **Simplify**, **Fix adjacency**, or **Delete selected**. |
| **Cut / Split** | `C` | Draw a cut line across polygons or lines. `Enter` or double-click finishes the cut; `Esc` cancels; `Backspace` removes the last point. |
| **Bucket Fill** | `B` | Click inside an enclosed area to create a new filled polygon, or click an existing (topmost) polygon to restyle its fill. Fill color and opacity are set in the inspector. |

### Brush selection

In the inspector, enable **Brush selection** (available with the Edit Vertices
tool) to drag a circular brush over polygons and lines. Features touched by the
brush are added to the multi-selection (hold **Ctrl** while brushing to remove
them). The panel also offers a **Radius** slider and a **Simplification** level
(Low / Medium / High) for the right-click **Simplify** action.

### Keyboard shortcuts

| Shortcut | Action |
| --- | --- |
| `V` | Pan & Select tool |
| `P` | Draw Polygon / Line tool |
| `F` | Freehand Draw tool |
| `X` | Eraser tool |
| `E` | Edit Vertices tool |
| `C` | Cut / Split tool |
| `B` | Bucket Fill tool |
| `Ctrl+Z` | Undo |
| `Ctrl+Y` or `Ctrl+Shift+Z` | Redo |
| `Ctrl+S` | Save Project |
| `Ctrl+Shift+S` | Save Project As… |
| `Ctrl+O` | Open Project… |
| `Enter` | Finish a line (Draw) or apply the cut (Cut / Split) |
| `Esc` | Close a menu, cancel the active draft/cut, or finish an open line (Draw) |
| `Backspace` | Remove the last placed vertex/point in Draw or Cut / Split |
| `Ctrl+click` | Add/remove a feature from the multi-selection in Edit Vertices |

On macOS, `Cmd` works in place of `Ctrl` for the modifier shortcuts.

### Projects, import, and export

- **Project menu** (top left): **New Project** (clears the map after
  confirmation), **Open Project…** (`Ctrl+O`), **Save Project** (`Ctrl+S`), and
  **Save Project As…** (`Ctrl+Shift+S`). Project files use the `.smproj`
  extension and store the feature collection with styles plus the camera view.
- **Import GeoJSON** merges supported polygons, multi-polygons, lines, and
  multi-lines into the current map, skips unsupported feature types with a
  message, and zooms to the imported features.
- **Export GeoJSON** writes all current features and their styles as a GeoJSON
  `FeatureCollection`.
- In the browser, opening and importing use a file picker, and saving uses the
  File System Access API when available or downloads the file otherwise.

## Known limitations

- **Browser geometry fallback:** In the browser build, Mapshaper may fail to
  load; geometry operations then fall back to Turf where a Turf implementation
  exists (simplify, union, cut of simple polygons/lines). Desktop (Tauri) builds
  have the full Mapshaper behavior.
- **Cutting polygons with holes in the browser:** When only the Turf fallback
  is available, cutting a polygon that has holes is a no-op (the original
  polygon is kept), because the fallback cannot reliably reconstruct holes.
- **Nested cavities:** Bucket Fill can report `Area is not closed` for some
  touching or nested cavity configurations even when the area looks enclosed.
- **Restyling overlap order:** Restyling a feature that is not topmost in an
  overlap stack can trigger a full reload of the static map source instead of an
  incremental update, which can briefly interrupt rendering on very large
  datasets.
- **Undo history:** History keeps the last 20 steps per session and is not
  saved in project files.
- **Desktop runtime testing:** The browser build is the primary tested runtime;
  the Tauri desktop runtime has not been exhaustively smoke-tested. Please
  report platform-specific issues.
- **No committed automated test suite yet** (see [CONTRIBUTING.md](CONTRIBUTING.md)).

## Deploying to Cloudflare Pages

GIS Editor is a static site after `npm run build`; the production files are in
`dist/`. Cloudflare Pages hosts it on its free plan and gives you a URL like
`https://<project-name>.pages.dev`. The current live site is
<https://gis-editor-xlt.pages.dev/>. Vite's default base (`/`) is correct
because Cloudflare Pages serves the site from the domain root—**do not change
`vite.config.ts` to a custom `base`**.

You need a free [Cloudflare account](https://dash.cloudflare.com/sign-up). If
you have never used Cloudflare Pages, pick **either** method below; both produce
the same site.

### Method A — Connect a GitHub repository (automatic deploys)

Best if your code is on GitHub: every push to `main` redeploys the site.

1. Push this project to a GitHub repository first (see
   [Publishing to GitHub](#publishing-to-github)).
2. Sign in to the [Cloudflare dashboard](https://dash.cloudflare.com/) and go
   to **Workers & Pages** in the left sidebar.
3. Select **Create** (or **Create application**), open the **Pages** tab, and
   choose **Connect to Git**.
4. Authorize Cloudflare for GitHub if prompted, then select your repository and
   click **Begin setup**.
5. Fill in the build settings:
   - **Project name:** for example `gis-editor` (this becomes
     `gis-editor.pages.dev`). The current live site uses the project name
     `gis-editor-xlt`, which gives `https://gis-editor-xlt.pages.dev/`.
   - **Production branch:** `main`.
   - **Framework preset:** `None` (or `Vite` if offered—the values below match
     either).
   - **Build command:** `npm run build`
   - **Build output directory:** `dist`
6. Optional: under **Environment variables** (or **Settings → Environment
   variables** afterwards), add `NODE_VERSION` with value `22` so Cloudflare
   uses Node 22 for the build (Vite 8 requires a modern Node version).
7. Click **Save and Deploy**. Wait for the build log to finish; Cloudflare
   prints the `https://<project-name>.pages.dev` URL when it is live.
8. Open that URL and test the app. If your URL is different from
   `https://gis-editor-xlt.pages.dev/`, update the **Live demo** link at the top
   of this README.

### Method B — Direct upload (no Git connection)

Best for a quick first deploy or if you do not want Cloudflare to access
GitHub.

1. On your computer, install dependencies and build the site:

   ```bash
   npm install
   npm run build
   ```

   This creates the `dist/` folder containing `index.html` and the bundled
   `assets/`.
2. In the [Cloudflare dashboard](https://dash.cloudflare.com/), open
   **Workers & Pages**, select **Create**, and open the **Pages** tab.
3. Choose **Upload assets** (direct upload).
4. Enter a **Project name** (for example `gis-editor`, or `gis-editor-xlt` to
   match the current live URL), then click **Create project**.
5. Drag the entire **`dist`** folder onto the upload area (or use **Select from
   computer** and pick the `dist` folder). Upload all files, then click **Deploy
   site**.
6. Cloudflare publishes the site at `https://<project-name>.pages.dev`. If your
   URL is different from `https://gis-editor-xlt.pages.dev/`, update the **Live
   demo** link at the top of this README.
7. When you change the code later, run `npm run build` again and upload a new
   deployment from the project's **Create deployment** button.

Notes:

- The free plan is sufficient; you do not need a custom domain.
- Only `dist/` is uploaded—never upload `node_modules/` or `src-tauri/target/`.
- Cloudflare Pages serves `index.html` at `/`, which matches Vite's default
  configuration.

## Publishing to GitHub

This project is published as a public GitHub repository:
[`red-rc/GIS-Editor`](https://github.com/red-rc/GIS-Editor). The local `main`
branch tracks `origin` (`https://github.com/red-rc/GIS-Editor.git`).

To publish new commits to that repository:

```bash
git status
git push
```

To publish a copy under a different GitHub account:

1. Create a new **empty public repository** on [github.com/new](https://github.com/new):
   - **Repository name:** `gis-editor` (or `GIS-Editor`; this becomes part of
     the URL, e.g. `https://github.com/<your-username>/gis-editor`).
   - Do **not** check "Add a README file", "Add .gitignore", or "Choose a
     license" when creating the repository if it is brand new and empty; this
     project already contains those files, and adding them on GitHub causes the
     first push to be rejected as non-empty.
   - Keep the repository **Public** so Cloudflare Pages and visitors can access
     it.
2. In the project folder (`GIS Editor`), point `origin` at your repository and
   push `main` (use `git remote set-url origin <url>` instead of `git remote add`
   if `origin` already exists):

   ```bash
   git remote add origin https://github.com/<your-username>/<repo-name>.git
   git push -u origin main
   ```

   If the folder has no local git repository at all (for example after
   downloading a ZIP), initialize one first:

   ```bash
   git init
   git add .
   git commit -m "Initial commit"
   git branch -M main
   git remote add origin https://github.com/<your-username>/<repo-name>.git
   git push -u origin main
   ```

3. GitHub asks you to sign in (or use a personal access token / SSH key) the
   first time you push. Refresh the repository page after the push to confirm
   the files are there.
4. Optional: in the repository's **About** panel on GitHub, add the description
   and a website link pointing to your Cloudflare Pages URL
   (`https://gis-editor-xlt.pages.dev/`).

Pushing is always a manual step—nothing in this project uploads or pushes code
automatically.

## Contributing

Contributions are welcome! Read [CONTRIBUTING.md](CONTRIBUTING.md) for setup,
the checks to run before a pull request, and the architecture rules (central
store, isolated tools, `geometryOps` isolation, permanent MapLibre layers,
`FeatureProps` contract, English-only UI). By participating you agree to follow
the [Code of Conduct](CODE_OF_CONDUCT.md).

## License

Released under the [MIT License](LICENSE). Copyright (c) 2026 GIS Editor
contributors.
