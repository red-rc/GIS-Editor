export interface ObjectMenuItem {
  label: string;
  onSelect?: () => void;
  /** Present for toggle rows; renders a check mark and aria-checked state. */
  checked?: boolean;
}

const VIEWPORT_MARGIN_PX = 8;

/**
 * Lightweight custom context menu for map objects. The DOM node is created lazily
 * once and reused; while open it owns window mousedown-capture and Escape listeners
 * and always releases them on close, item activation, or tool deactivation.
 */
export class ObjectContextMenu {
  private menu: HTMLDivElement | null = null;
  private items: ObjectMenuItem[] = [];
  private onCloseCallback: (() => void) | null = null;
  private listenersAttached = false;

  isOpen(): boolean {
    return this.menu !== null && !this.menu.hidden;
  }

  contains(target: Node | null): boolean {
    return this.menu !== null && target !== null && this.menu.contains(target);
  }

  open(clientX: number, clientY: number, items: ObjectMenuItem[], onClose?: () => void): void {
    this.close();
    const menu = this.ensureMenu();
    this.items = items;
    this.onCloseCallback = onClose ?? null;

    menu.replaceChildren();
    items.forEach((item, index) => {
      if (typeof item.onSelect !== 'function') {
        const label = document.createElement('div');
        label.className = 'object-context-menu-item object-menu-label';
        label.setAttribute('role', 'presentation');
        label.textContent = item.label;
        menu.appendChild(label);
        return;
      }
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'object-context-menu-item';
      const isToggle = typeof item.checked === 'boolean';
      button.setAttribute('role', isToggle ? 'menuitemcheckbox' : 'menuitem');
      if (isToggle) button.setAttribute('aria-checked', String(item.checked));
      button.tabIndex = -1;
      button.textContent = item.checked === true ? `✓ ${item.label}` : item.label;
      button.addEventListener('click', () => {
        const current = this.items[index];
        if (!current || typeof current.onSelect !== 'function') return;
        this.close();
        current.onSelect();
      });
      menu.appendChild(button);
    });

    menu.hidden = false;
    // Measure after showing so the menu clamps inside 800x600 viewports too.
    menu.style.left = '0px';
    menu.style.top = '0px';
    const width = menu.offsetWidth;
    const height = menu.offsetHeight;
    const maxLeft = Math.max(VIEWPORT_MARGIN_PX, window.innerWidth - width - VIEWPORT_MARGIN_PX);
    const maxTop = Math.max(VIEWPORT_MARGIN_PX, window.innerHeight - height - VIEWPORT_MARGIN_PX);
    const left = Math.min(Math.max(clientX, VIEWPORT_MARGIN_PX), maxLeft);
    const top = Math.min(Math.max(clientY, VIEWPORT_MARGIN_PX), maxTop);
    menu.style.left = `${left}px`;
    menu.style.top = `${top}px`;

    this.attachListeners();
  }

  close(): void {
    this.detachListeners();
    if (this.menu) this.menu.hidden = true;
    this.items = [];
    const callback = this.onCloseCallback;
    this.onCloseCallback = null;
    callback?.();
  }

  private ensureMenu(): HTMLDivElement {
    if (!this.menu) {
      const menu = document.createElement('div');
      menu.className = 'object-context-menu';
      menu.setAttribute('role', 'menu');
      menu.hidden = true;
      document.body.appendChild(menu);
      this.menu = menu;
    }
    return this.menu;
  }

  private attachListeners(): void {
    if (this.listenersAttached) return;
    window.addEventListener('mousedown', this.handleWindowMouseDown, true);
    window.addEventListener('keydown', this.handleWindowKeyDown, true);
    this.listenersAttached = true;
  }

  private detachListeners(): void {
    if (!this.listenersAttached) return;
    window.removeEventListener('mousedown', this.handleWindowMouseDown, true);
    window.removeEventListener('keydown', this.handleWindowKeyDown, true);
    this.listenersAttached = false;
  }

  private readonly handleWindowMouseDown = (event: MouseEvent): void => {
    if (!this.isOpen()) return;
    const target = event.target;
    if (target instanceof Node && this.contains(target)) return;
    this.close();
  };

  private readonly handleWindowKeyDown = (event: KeyboardEvent): void => {
    if (!this.isOpen() || event.key !== 'Escape') return;
    event.preventDefault();
    event.stopPropagation();
    this.close();
  };
}
