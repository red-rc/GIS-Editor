/**
 * Inline SVG icon set (no icon-font or external dependency).
 * Every icon uses a 24x24 viewBox and inherits the current text color.
 */
const ICONS: Record<string, string> = {
  brand:
    '<path d="M3 6.5 8.5 4l7 2.6L21 4v13.5L15.5 20l-7-2.6L3 20V6.5Z"/><path d="M8.5 4v13.4"/><path d="M15.5 6.6V20"/>',
  'chevron-down': '<path d="m6 9 6 6 6-6"/>',
  'chevron-left': '<path d="m15 6-6 6 6 6"/>',
  'chevron-right': '<path d="m9 6 6 6-6 6"/>',
  'new-project':
    '<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8l-5-5Z"/><path d="M14 3v5h5"/><path d="M12 12v6"/><path d="M9 15h6"/>',
  'open-folder':
    '<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Z"/>',
  save:
    '<path d="M15.2 3a2 2 0 0 1 1.4.6l3.8 3.8a2 2 0 0 1 .6 1.4V19a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2Z"/><path d="M17 21v-7a1 1 0 0 0-1-1H8a1 1 0 0 0-1 1v7"/><path d="M7 3v4a1 1 0 0 0 1 1h7"/>',
  'save-as':
    '<rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2"/>',
  import: '<path d="M12 3v12"/><path d="m7 10 5 5 5-5"/><path d="M4 19h16"/>',
  export: '<path d="M12 15V3"/><path d="m7 8 5-5 5 5"/><path d="M4 19h16"/>',
  sliders:
    '<path d="M4 6h9"/><path d="M17 6h3"/><circle cx="15" cy="6" r="2"/><path d="M4 12h3"/><path d="M11 12h9"/><circle cx="9" cy="12" r="2"/><path d="M4 18h7"/><path d="M15 18h5"/><circle cx="13" cy="18" r="2"/>',
  cursor: '<path d="m5 3 14 8-6.5 1.5L10 19 5 3Z"/>',
  hand:
    '<path d="M18 11V6a2 2 0 0 0-4 0v5"/><path d="M14 10V4a2 2 0 0 0-4 0v6"/><path d="M10 10.5V6a2 2 0 0 0-4 0v8"/><path d="M18 8a2 2 0 1 1 4 0v6a8 8 0 0 1-8 8h-2c-2.8 0-4.5-.86-5.99-2.34l-3.6-3.6a2 2 0 0 1 2.83-2.82L7 15"/>',
  polygon:
    '<path d="M12 4 20 9.5 17 19H7L4 9.5 12 4Z"/><circle cx="12" cy="4" r="1.4" fill="currentColor" stroke="none"/><circle cx="20" cy="9.5" r="1.4" fill="currentColor" stroke="none"/><circle cx="17" cy="19" r="1.4" fill="currentColor" stroke="none"/><circle cx="7" cy="19" r="1.4" fill="currentColor" stroke="none"/><circle cx="4" cy="9.5" r="1.4" fill="currentColor" stroke="none"/>',
  line:
    '<path d="M4 18 9 7l6 8 5-11"/><circle cx="4" cy="18" r="1.4" fill="currentColor" stroke="none"/><circle cx="9" cy="7" r="1.4" fill="currentColor" stroke="none"/><circle cx="15" cy="15" r="1.4" fill="currentColor" stroke="none"/><circle cx="20" cy="4" r="1.4" fill="currentColor" stroke="none"/>',
  freehand:
    '<path d="M3 16c2.4-6.2 5-6.2 7.2 0s4.8 5 7.3-2.2"/><circle cx="19" cy="6" r="1.6" fill="currentColor" stroke="none"/>',
  eraser:
    '<path d="M8 20h11"/><path d="m5 14 8-8a2 2 0 0 1 2.8 0l4.2 4.2a2 2 0 0 1 0 2.8l-7 7H8l-3-3a2 2 0 0 1 0-3Z"/><path d="m10 9 5 5"/>',
  scissors:
    '<circle cx="6" cy="6" r="2.5"/><circle cx="6" cy="18" r="2.5"/><path d="M8.1 7.6 20 18"/><path d="M8.1 16.4 20 6"/>',
  bucket:
    '<path d="M5 11 12 4l7 7-7 7-7-7Z"/><path d="m19 14 1.5 2.5a1.8 1.8 0 0 1-3 0L19 14Z"/>',
  eyedropper:
    '<path d="m2 22 1-1h3l9-9"/><path d="M3 21v-3l9-9"/><path d="m15 6 3.4-3.4a2.1 2.1 0 1 1 3 3L18 9l.4.4a2.1 2.1 0 1 1-3 3l-3.8-3.8a2.1 2.1 0 1 1 3-3l.4.4Z"/>',
  edit: '<path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L8 18l-4 1 1-4Z"/>',
  trash:
    '<path d="M4 7h16"/><path d="M9 7V4h6v3"/><path d="M6 7l1 13h10l1-13"/><path d="M10 11v5"/><path d="M14 11v5"/>',
  info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v5"/><path d="M12 8h.01"/>',
  'check-circle': '<circle cx="12" cy="12" r="9"/><path d="m8.5 12.5 2.5 2.5 4.5-5"/>',
  'alert-circle': '<circle cx="12" cy="12" r="9"/><path d="M12 8v5"/><path d="M12 16h.01"/>',
  undo: '<polyline points="9 14 4 9 9 4"/><path d="M20 20v-7a4 4 0 0 0-4-4H4"/>',
  redo: '<polyline points="15 14 20 9 15 4"/><path d="M4 20v-7a4 4 0 0 1 4-4h12"/>',
};

export function icon(name: string, size = 18): string {
  const body = ICONS[name];
  if (!body) return '';
  return `<svg class="icon" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">${body}</svg>`;
}

/** Replace `[data-icon]` placeholders in static markup with inline SVG icons. */
export function hydrateIcons(root: ParentNode = document): void {
  root.querySelectorAll<HTMLElement>('[data-icon]').forEach((element) => {
    const name = element.dataset.icon ?? '';
    const rawSize = Number(element.dataset.iconSize);
    const size = Number.isFinite(rawSize) && rawSize > 0 ? rawSize : 18;
    element.innerHTML = icon(name, size);
  });
}
