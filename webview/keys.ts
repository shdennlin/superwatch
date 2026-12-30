// The page side of the keyboard shortcuts that move focus or show the help overlay. Which
// key does what is in shortcuts.ts; main.ts routes each key here or to a toolbar control.
import { button, changesIcon, element, text, TOOL_ICONS } from './dom';
import { icon, PIN_PATH } from './graph';
import { commitTable } from './virtual';
import { SHORTCUT_GROUPS, type ShortcutIcon } from './shortcuts';

export type RowStep = 'next' | 'prev' | 'first' | 'last';

/** Move through the commit rows of a repository page, selecting the one reached (as a click
 * would). `false` when the page has no commit table. */
export function moveRow(step: RowStep): boolean {
  const table = commitTable();
  if (!table?.oids.length) return false;
  const { oids } = table;
  const selected = table.selected === null ? -1 : oids.indexOf(table.selected);
  const focused = table.focused();
  const from = selected >= 0 ? selected : focused === null ? -1 : oids.indexOf(focused);
  const last = oids.length - 1;
  let to: number;
  if (step === 'first') to = 0;
  else if (step === 'last') to = last;
  else if (step === 'next') to = from < 0 ? 0 : Math.min(from + 1, last);
  else to = from < 0 ? 0 : Math.max(from - 1, 0);
  const row = table.reveal(oids[to], 'nearest');
  if (!row) return false;
  row.focus({ preventScroll: true });
  if (row.getAttribute('aria-pressed') !== 'true') row.click();
  return true;
}

/** Move the focus to the previous or next card of the All Wall. `false` when there are none. */
export function moveCard(step: 1 | -1): boolean {
  const cards = [...document.querySelectorAll<HTMLElement>('.wall-page article')];
  if (!cards.length) return false;
  const at = cards.findIndex((card) => card.contains(document.activeElement));
  const to = at < 0 ? 0 : Math.min(Math.max(at + step, 0), cards.length - 1);
  cards[to].querySelector<HTMLElement>('button, a[href], [tabindex="0"]')?.focus();
  return true;
}

let overlay: HTMLElement | null = null;

/** Whether the help overlay is open (it takes the keys: only Esc and ? do anything). */
export function helpOpen(): boolean {
  return overlay !== null;
}

export function toggleHelp(): void {
  if (overlay) closeHelp(); else openHelp();
}

export function closeHelp(): boolean {
  if (!overlay) return false;
  overlay.remove();
  overlay = null;
  return true;
}

/** A keyboard, for the button that opens the list and its heading. */
export function keyboardIcon(): SVGSVGElement {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  for (const [name, value] of Object.entries({ viewBox: '0 0 16 16', width: '16', height: '16', 'aria-hidden': 'true', fill: 'none',
    stroke: 'currentColor', 'stroke-width': '1.2', 'stroke-linecap': 'round' })) svg.setAttribute(name, value);
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  path.setAttribute('d', 'M2.5 4h11a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1h-11a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1ZM4 6.5h.01M6.7 6.5h.01M9.4 6.5h.01M12 6.5h.01M5 9.5h6');
  svg.append(path);
  return svg;
}

/** `j  k` as two keycaps; a dash between keys (`1 – 9`) stays a word. */
const keycaps = (keys: string): HTMLElement =>
  element('span', 'help-keys', keys.split(/\s+/).map((key) => (key === '–' ? text('span', key) : text('kbd', key))));

/** The same drawing as the button (or mark) that does it on screen. */
function shortcutIcon(name: ShortcutIcon | undefined): HTMLElement {
  const holder = element('span', 'help-icon');
  holder.setAttribute('aria-hidden', 'true');
  const draw = (d: string, stroke = false) => {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    for (const [key, value] of Object.entries({ viewBox: '0 0 16 16', width: '15', height: '15' })) svg.setAttribute(key, value);
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('d', d);
    for (const [key, value] of Object.entries(stroke ? { fill: 'none', stroke: 'currentColor', 'stroke-width': '1.3', 'stroke-linejoin': 'round' }
      : { fill: 'currentColor', 'fill-rule': 'evenodd' })) path.setAttribute(key, value);
    svg.append(path);
    holder.append(svg);
  };
  if (name === 'refresh' || name === 'checkout' || name === 'pointer' || name === 'find') draw(TOOL_ICONS[name]!);
  else if (name === 'branch') holder.append(icon('branch') as unknown as Node);
  else if (name === 'changes') holder.append(changesIcon() as unknown as Node);
  else if (name === 'pin') draw(PIN_PATH, true);
  else if (name) holder.textContent = name === 'new' ? '+' : name === 'close' ? '×' : '⇄';
  return holder;
}

function openHelp(): void {
  const groups = SHORTCUT_GROUPS.map((group) => element('section', 'help-group', [
    text('h3', group.title),
    ...group.rows.map(([keys, action, mark]) => element('div', 'help-row', [shortcutIcon(mark), keycaps(keys), text('span', action)])),
  ]));
  const close = button('×', 'Close keyboard shortcuts', () => closeHelp(), 'icon-button help-close');
  const heading = element('h2', 'help-title', [keyboardIcon() as unknown as Node, text('span', 'Keyboard shortcuts')]);
  const dialog = element('div', 'help-dialog', [
    element('div', 'help-head', [heading, close]),
    element('div', 'help-list', groups),
  ]);
  dialog.setAttribute('role', 'dialog');
  dialog.setAttribute('aria-modal', 'true');
  dialog.setAttribute('aria-label', 'Keyboard shortcuts');
  overlay = element('div', 'help-overlay', [dialog]);
  overlay.addEventListener('pointerdown', (event) => { if (event.target === overlay) closeHelp(); });
  document.body.append(overlay);
  close.focus();
}
