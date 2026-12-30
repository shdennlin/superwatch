// A searchable multi-select for the repository toolbar: a button that opens a panel with a
// search box, a list of options with check marks, and Clear. Pure DOM; the page owns the
// selection and re-renders with it. The open panel survives that re-render.
import { button, element, selectOnFocus, text } from './dom';
import { navigationKey } from './shortcuts';

export type MultiOption = readonly [value: string, label: string];

export type MultiSelectOptions = {
  /** The accessible name of the control, e.g. "Branches". */
  label: string;
  /** Id of the trigger button (the visible label points at it). */
  id: string;
  /** What the trigger says with nothing picked, e.g. "Show All". */
  allLabel: string;
  options: readonly MultiOption[];
  selected: readonly string[];
  /** The new selection, in option order. */
  onChange(values: string[]): void;
  /** Shown at the top of the panel (e.g. a mode switch). */
  header?: HTMLElement;
  /** Put before the trigger text when something is picked, e.g. "Exclude: ". */
  prefix?: string;
};

/** Pickers that are open, by label, with what was typed in their search. Kept across the
 * re-render a pick causes; cleared when the picker closes. */
const openPickers = new Map<string, { query: string }>();
/** The option to focus again after a pick (the re-render replaces it). */
let refocus: { label: string; value: string } | null = null;

const shown = (o: MultiSelectOptions): string => {
  if (o.selected.length === 0) return o.allLabel;
  const names = o.selected.length === 1
    ? o.options.find(([value]) => value === o.selected[0])?.[1] ?? o.selected[0]
    : `${o.selected.length} selected`;
  return `${o.prefix ?? ''}${names}`;
};

function setOpen(root: HTMLElement, open: boolean): void {
  const panel = root.querySelector<HTMLElement>(':scope > .multi-panel');
  const trigger = root.querySelector<HTMLElement>(':scope > .multi-trigger');
  if (panel) panel.hidden = !open;
  trigger?.setAttribute('aria-expanded', String(open));
}

/** Close every open picker that does not contain `target` (a click elsewhere on the page). */
function closeOthers(target: Node | null): void {
  for (const label of [...openPickers.keys()]) {
    const root = document.querySelector<HTMLElement>(`[data-multi="${CSS.escape(label)}"]`);
    if (root?.contains(target)) continue;
    openPickers.delete(label);
    if (root) setOpen(root, false);
  }
}
document.addEventListener('pointerdown', (event) => closeOthers(event.target as Node | null));
/** Close every open picker (Esc, from anywhere on the page). */
export function closePickers(): void {
  closeOthers(null);
}

export function multiSelect(o: MultiSelectOptions): HTMLElement {
  const root = element('span', 'tool multi');
  root.dataset.multi = o.label;
  const label = text('label', `${o.label}:`);
  label.setAttribute('for', o.id);

  const trigger = element('button', 'dropdown multi-trigger');
  trigger.type = 'button';
  trigger.id = o.id;
  trigger.setAttribute('aria-label', o.label);
  trigger.setAttribute('aria-haspopup', 'listbox');
  trigger.setAttribute('aria-expanded', 'false');
  trigger.textContent = shown(o);

  // Open across the re-render a pick causes; set before the panel is in the page.
  const isOpen = openPickers.has(o.label);
  trigger.setAttribute('aria-expanded', String(isOpen));
  const panel = element('div', 'multi-panel');
  panel.hidden = !isOpen;
  const search = element('input', 'multi-search');
  search.type = 'search';
  search.placeholder = 'Search';
  search.setAttribute('aria-label', `Search ${o.label}`);
  selectOnFocus(search);
  const list = element('ul', 'multi-list');
  list.setAttribute('role', 'listbox');
  list.setAttribute('aria-multiselectable', 'true');
  list.setAttribute('aria-label', o.label);
  const items: HTMLElement[] = [];
  const toggle = (value: string) => {
    const next = o.selected.includes(value) ? o.selected.filter((v) => v !== value) : [...o.selected, value];
    refocus = { label: o.label, value };
    o.onChange(o.options.filter(([v]) => next.includes(v)).map(([v]) => v));
  };
  for (const [value, name] of o.options) {
    const picked = o.selected.includes(value);
    const item = element('li', 'multi-option');
    item.setAttribute('role', 'option');
    item.setAttribute('aria-selected', String(picked));
    item.setAttribute('aria-label', name);
    item.tabIndex = -1;
    item.dataset.value = value;
    item.append(text('span', picked ? '✓' : '', 'check'), text('span', name));
    item.addEventListener('click', () => toggle(value));
    items.push(item);
    list.append(item);
  }
  const visible = () => items.filter((item) => !item.hidden);
  const filter = (query: string) => {
    const needle = query.trim().toLowerCase();
    for (const item of items) item.hidden = needle !== '' && !(item.getAttribute('aria-label') ?? '').toLowerCase().includes(needle);
  };
  search.addEventListener('input', () => {
    openPickers.set(o.label, { query: search.value });
    filter(search.value);
  });
  // Ctrl+N / Ctrl+P move like the arrow keys (navigationKey).
  search.addEventListener('keydown', (event) => {
    if (navigationKey(event) === 'ArrowDown') { event.preventDefault(); visible()[0]?.focus(); }
  });
  list.addEventListener('keydown', (event) => {
    const current = document.activeElement as HTMLElement | null;
    const at = visible().indexOf(current as HTMLElement);
    const key = navigationKey(event);
    if (key === 'ArrowDown') { event.preventDefault(); visible()[Math.min(at + 1, visible().length - 1)]?.focus(); }
    if (key === 'ArrowUp') {
      event.preventDefault();
      if (at <= 0) search.focus(); else visible()[at - 1].focus();
    }
    if ((event.key === 'Enter' || event.key === ' ') && at >= 0) {
      event.preventDefault();
      toggle(visible()[at].dataset.value ?? '');
    }
  });

  const clear = button('Clear', 'Clear', () => { refocus = null; o.onChange([]); }, 'multi-clear');
  clear.disabled = o.selected.length === 0;
  panel.append(...(o.header ? [o.header] : []), search, list, element('div', 'multi-foot', [clear]));

  if (isOpen) {
    const query = openPickers.get(o.label)!.query;
    search.value = query;
    filter(query);
  }
  trigger.addEventListener('click', () => {
    const open = !openPickers.has(o.label);
    if (open) openPickers.set(o.label, { query: '' }); else openPickers.delete(o.label);
    setOpen(root, open);
    if (open) search.focus();
  });
  trigger.addEventListener('keydown', (event) => {
    if (event.key === 'ArrowDown' && !openPickers.has(o.label)) { event.preventDefault(); trigger.click(); }
  });
  panel.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    openPickers.delete(o.label);
    setOpen(root, false);
    trigger.focus();
  });

  root.append(label, trigger, panel);
  // Focus returns to the option that was just picked, if this picker is the one picked from.
  if (refocus?.label === o.label) {
    const { value } = refocus;
    refocus = null;
    requestAnimationFrame(() => items.find((item) => item.dataset.value === value)?.focus());
  }
  return root;
}
