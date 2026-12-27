# Screenshots

This folder contains the real screenshots of GIS Editor shown in the main
[README](../../README.md), plus this guide. Every image is a full-resolution
desktop capture of the app in its light theme.

## Current screenshots

| File | Resolution | README section | Caption |
| --- | --- | --- | --- |
| `main-window.png` | 1919 × 911 | Main window | The editor on launch: Pan & Select active, the tool rail on the left, and the inspector with style defaults and project overview on the right. |
| `edit-vertices.png` | 1919 × 898 | Edit Vertices | Editing a selected polygon with vertex handles and midpoint phantoms; the inspector shows its style and a 3,256.10 km² selected-area readout. |
| `brush-selection.png` | 1919 × 898 | Brush selection | Brush selection touching three polygons (highlighted in amber), with brush radius and simplification controls and the combined selected area in the inspector. |
| `bucket-fill.png` | 1919 × 866 | Bucket Fill | Bucket Fill creating a new red polygon inside an enclosed gap between two blue polygons, using the fill color and opacity set in the inspector. |

The README references these files with normal Markdown image links:

```markdown
![GIS Editor main window](docs/screenshots/main-window.png)
![Edit Vertices tool](docs/screenshots/edit-vertices.png)
![Brush selection](docs/screenshots/brush-selection.png)
![Bucket Fill](docs/screenshots/bucket-fill.png)
```

## Guidelines for updating or adding screenshots

- **Keep the original resolution.** Full-size 1920 × 1080 captures (or the
  current ~1919 px-wide desktop window captures) are fine. Do **not** crop or
  resize screenshots just to make them smaller; GitHub and the README scale wide
  images down to the page column automatically.
- **Save as PNG** in this folder, using the existing filenames to replace an
  image in place. If you add a new screenshot, add a matching section and image
  link to the **Screenshots** section of the root `README.md` and a row to the
  table above.
- **Keep the light theme** and make sure the relevant tool, map content, and
  inspector panel are readable at README width.
- **Avoid sensitive content:** no personal file paths, API keys, email
  addresses, or unrelated desktop windows.
- **Keep files reasonably sized.** PNG is preferred for crisp UI text. If a
  capture is unusually large, compress it losslessly (for example with a PNG
  optimizer) rather than reducing its dimensions or cropping it.
- **Update captions** if the UI or the scenario shown in a screenshot changes,
  so the README caption still describes the image accurately.
- Preview `README.md` on GitHub (or in your editor) to confirm every image
  loads before committing.

Commit the updated images and docs and push them to GitHub as usual.
