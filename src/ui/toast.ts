import { icon } from '../icons';
import type { NotifyTone } from '../tools/types';

const MAX_VISIBLE_TOASTS = 4;
const DEFAULT_DURATION_MS = 3800;
const ERROR_DURATION_MS = 6500;

const TONE_ICONS: Record<NotifyTone, string> = {
  info: 'info',
  success: 'check-circle',
  error: 'alert-circle',
};

let region: HTMLElement | null = null;

export function initToasts(element: HTMLElement): void {
  region = element;
}

/** Show a transient status message. Messages are inserted as text, never as HTML. */
export function showToast(message: string, tone: NotifyTone = 'info', durationMs?: number): void {
  if (!region) {
    console.log(`[${tone}] ${message}`);
    return;
  }

  while (region.children.length >= MAX_VISIBLE_TOASTS) {
    region.firstElementChild?.remove();
  }

  const toast = document.createElement('div');
  toast.className = `toast toast-${tone}`;
  toast.setAttribute('role', tone === 'error' ? 'alert' : 'status');

  const iconEl = document.createElement('span');
  iconEl.className = 'toast-icon';
  iconEl.innerHTML = icon(TONE_ICONS[tone], 17);

  const textEl = document.createElement('span');
  textEl.className = 'toast-message';
  textEl.textContent = message;

  toast.append(iconEl, textEl);
  region.appendChild(toast);

  const dismiss = (): void => {
    window.clearTimeout(timer);
    if (!toast.isConnected) return;
    toast.classList.add('toast-leaving');
    window.setTimeout(() => toast.remove(), 220);
  };

  const timer = window.setTimeout(dismiss, durationMs ?? (tone === 'error' ? ERROR_DURATION_MS : DEFAULT_DURATION_MS));
  toast.addEventListener('click', dismiss);
}
