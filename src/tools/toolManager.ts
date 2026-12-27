import type { MapMouseEvent } from 'maplibre-gl';
import type { Tool, ToolContext, ToolMouseHandlerName } from './types';

/**
 * Owns the active tool lifecycle and routes MapLibre mouse events plus keyboard
 * events to the active tool. Later stages register additional Tool implementations
 * without changing toolbar rendering or the MapView.
 */
export class ToolManager {
  private readonly tools = new Map<string, Tool>();
  private readonly listeners = new Set<(tool: Tool | null) => void>();
  private active: Tool | null = null;

  constructor(
    private readonly context: ToolContext,
    tools: readonly Tool[],
  ) {
    for (const tool of tools) this.tools.set(tool.definition.id, tool);
    this.bindMapMouseEvents();
  }

  getActive(): Tool | null {
    return this.active;
  }

  /** Subscribe to active-tool changes; returns an unsubscribe function. */
  onChange(listener: (tool: Tool | null) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Activate a registered tool by id. Returns false for unknown or unimplemented ids. */
  activate(id: string): boolean {
    const next = this.tools.get(id);
    if (!next) return false;

    if (this.active === next) {
      this.emit();
      return true;
    }

    this.active?.onDeactivate(this.context);
    this.active = next;
    next.onActivate(this.context);
    this.emit();
    return true;
  }

  /** Route a keyboard event to the active tool; returns true when the tool consumed it. */
  handleKeyDown(event: KeyboardEvent): boolean {
    if (!this.active?.onKeyDown) return false;
    return this.active.onKeyDown(event, this.context) === true;
  }

  /** Cancel any uncommitted draft/drag in the active tool; returns true when something was cancelled. */
  cancelActiveDraft(): boolean {
    if (!this.active?.cancelInProgress) return false;
    return this.active.cancelInProgress(this.context) === true;
  }

  /** Re-run the activation lifecycle of the active tool to drop transient drafts/overlays. */
  refreshActive(): void {
    const active = this.active;
    if (!active) return;
    active.onDeactivate(this.context);
    active.onActivate(this.context);
  }

  /**
   * Listen once on the MapLibre map and forward events to whichever tool is active.
   * Handlers are passive observers here: ToolManager never calls preventDefault or
   * stops propagation, so MapLibre's built-in drag/pan/zoom handlers keep working.
   */
  private bindMapMouseEvents(): void {
    const map = this.context.map;
    map.on('mousedown', (event: MapMouseEvent) => this.dispatchMouse('onMouseDown', event));
    map.on('mousemove', (event: MapMouseEvent) => this.dispatchMouse('onMouseMove', event));
    map.on('mouseup', (event: MapMouseEvent) => this.dispatchMouse('onMouseUp', event));
    map.on('click', (event: MapMouseEvent) => this.dispatchMouse('onClick', event));
    map.on('dblclick', (event: MapMouseEvent) => this.dispatchMouse('onDblClick', event));
    map.on('contextmenu', (event: MapMouseEvent) => this.dispatchMouse('onContextMenu', event));
  }

  private dispatchMouse(method: ToolMouseHandlerName, event: MapMouseEvent): void {
    const active = this.active;
    if (!active) return;
    active[method]?.(event, this.context);
  }

  private emit(): void {
    for (const listener of this.listeners) listener(this.active);
  }
}
