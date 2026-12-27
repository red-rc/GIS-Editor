# Screenshots

The SVG files in this folder are neutral placeholders referenced by the main
[README](../../README.md). They are not real UI screenshots. Replace them with
your own captures of GIS Editor when the app is ready to show off.

## Recommended filenames and captions

| File | README section | Recommended caption | What to capture |
| --- | --- | --- | --- |
| `main-window.svg` (or `.png`) | Main window | The editor with the map canvas, tool rail, inspector, and project controls. | Full window or browser view with a few styled polygons/lines on the map, the left toolbar, the right inspector, and the top bar visible. |
| `edit-vertices.svg` (or `.png`) | Edit Vertices | Dragging vertices, adding midpoints, and editing object geometry. | The Edit Vertices tool active on a selected polygon, showing vertex handles, midpoint phantoms, and the inspector style controls. |
| `brush-selection.svg` (or `.png`) | Brush selection | Selecting multiple polygons with the brush to edit or simplify them together. | Brush selection enabled in the inspector, several polygons highlighted by the brush, and the brush radius / simplification controls visible. |
| `bucket-fill.svg` (or `.png`) | Bucket Fill | Filling an enclosed area with a new polygon, or recoloring an existing one. | Bucket Fill tool active, the Fill color/opacity panel open in the inspector, and an enclosed area being filled or already filled. |
| `fix-adjacency.svg` (or `.png`) | Fix adjacency | Aligning near-coincident boundaries between neighboring polygons. | Two or more touching polygons selected, with the right-click menu showing **Fix adjacency** (or a before/after view of aligned borders). |

Suggested capture size is **1280 × 720** (16:9) or **1600 × 900**. Use the light
theme (the app's default), keep the map readable, and avoid showing personal
file paths, API keys, or unrelated desktop windows.

## How to replace a placeholder

### Option 1 — Overwrite the SVG content (same filenames, no README edits)

If your image is an SVG (for example exported from a vector tool, or a
screenshot wrapped in an `<svg>` element with an embedded `<image>`), replace
the contents of each `docs/screenshots/<name>.svg` file and keep the same
filenames. The README links continue to work without any edits. A screenshot
wrapped as SVG usually looks like this:

```xml
<svg xmlns="http://www.w3.org/2000/svg" width="1280" height="720" viewBox="0 0 1280 720" role="img" aria-label="GIS Editor main window">
  <image href="data:image/png;base64,..." width="1280" height="720"/>
</svg>
```

### Option 2 — Save PNGs and update the README links (recommended for normal screenshots)

1. Save your screenshots in this folder using the filenames from the table
   above with a `.png` extension, for example:

   ```text
   docs/screenshots/main-window.png
   docs/screenshots/edit-vertices.png
   docs/screenshots/brush-selection.png
   docs/screenshots/bucket-fill.png
   docs/screenshots/fix-adjacency.png
   ```

2. Delete the matching placeholder `.svg` files (or keep them if you prefer;
   only the files referenced by the README are shown on GitHub).
3. In the root `README.md`, change the five image links in the **Screenshots**
   section from `.svg` to `.png`:

   ```markdown
   ![GIS Editor main window](docs/screenshots/main-window.png)
   ![Edit Vertices tool](docs/screenshots/edit-vertices.png)
   ![Brush selection](docs/screenshots/brush-selection.png)
   ![Bucket Fill](docs/screenshots/bucket-fill.png)
   ![Fix adjacency](docs/screenshots/fix-adjacency.png)
   ```

4. Update the captions under each image if your screenshot shows something
   different, and remove the sentence in the Screenshots section that says the
   images are placeholders.
5. Preview `README.md` on GitHub (or in your editor) to confirm every image
   loads.

Commit the updated files and push them to GitHub as usual. Keep screenshots
reasonably compressed (for example with a PNG optimizer or by saving as PNG at
1280 × 720) so the repository stays small.
