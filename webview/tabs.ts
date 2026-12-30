/** Sub-tabs: ARIA tablist with roving tabindex. Arrow/Home/End move focus, Enter or
 * Space selects, Alt+Shift+Arrow or dragging a tab onto another reorders (pages only:
 * Overview and All Wall stay first); selection and reordering go to the host
 * reducer (the same one the native previous/next commands use). */
import type { PagesView, TabView } from '../src/pages/model';
import { button, element, text } from './dom';
import { draggedId, sortable } from './reorder';
import { keyboardIcon } from './keys';

export interface TabActions {
  newPage(): void;
  /** VS Code's searchable Go to Page… list (the host's quick pick). */
  goToPage(): void;
  /** Show the keyboard shortcuts. */
  help(): void;
  select(pageId: string): void;
  close(pageId: string): void;
  reorder(pageId: string, index: number): void;
  /** Remember which tab should hold focus after the next render. */
  focus(pageId: string): void;
}

/** The page number shortcuts: Option (Alt) + 1…9. Cmd/Ctrl + digit stays VS Code's
 * (decided 2026-11-18). */
const MOD = /Mac|iPhone|iPad/.test(navigator.platform) ? '⌥' : 'Alt+';

export const tabDomId = (id: string) => `tab-${encodeURIComponent(id).replace(/%/g, '_')}`;
export const panelDomId = (id: string) => `panel-${encodeURIComponent(id).replace(/%/g, '_')}`;

export function renderTabs(pages: PagesView, actions: TabActions): HTMLElement {
  const list = element('div', 'tablist');
  list.setAttribute('role', 'tablist');
  list.setAttribute('aria-label', 'Pages');
  const buttons: HTMLButtonElement[] = [];
  pages.tabs.forEach((tab: TabView, index) => {
    const selected = tab.id === pages.active;
    const item = element('div', `tab-item${selected ? ' selected' : ''}${tab.available ? '' : ' unavailable'}`);
    // Right-click menu (webview/context in package.json): Close and Close Others. On the item,
    // so the pin mark and × open it too. Pinned tabs are not among the others.
    item.dataset.vscodeContext = JSON.stringify({ webviewSection: 'tab', pageId: tab.id, swClosable: tab.closable,
      swOthers: pages.tabs.some((t) => t.id !== tab.id && t.closable && !t.pinned),
      swAny: pages.tabs.some((t) => t.closable && !t.pinned) });
    // Overview and All Wall stay at the left edge while the other tabs scroll under them.
    if (tab.kind === 'builtin') item.classList.add('fixed');
    const node = element('button', 'tab');
    node.type = 'button';
    node.id = tabDomId(tab.id);
    node.dataset.page = tab.id;
    node.setAttribute('role', 'tab');
    node.setAttribute('aria-selected', String(selected));
    node.setAttribute('aria-controls', panelDomId(tab.id));
    node.tabIndex = selected ? 0 : -1;
    node.textContent = '';
    // The number the Option+digit shortcut jumps to (1…9). Hidden from assistive tech so
    // the tab's name stays its label.
    if (index < 9) {
      const number = text('span', String(index + 1), 'tab-number');
      number.setAttribute('aria-hidden', 'true');
      node.append(number);
    }
    node.append(tab.label);
    node.title = !tab.available ? `${tab.label} is not in the current snapshot`
      : index < 9 ? `${tab.label} (${MOD}${index + 1})` : tab.label;
    node.addEventListener('click', () => { actions.focus(tab.id); actions.select(tab.id); });
    node.addEventListener('keydown', (event) => {
      const move = (to: number) => {
        const target = buttons[(to + buttons.length) % buttons.length];
        target.focus();
        target.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      };
      if (event.altKey && event.shiftKey && (event.key === 'ArrowLeft' || event.key === 'ArrowRight')) {
        event.preventDefault();
        actions.focus(tab.id);
        actions.reorder(tab.id, index + (event.key === 'ArrowLeft' ? -1 : 1));
        return;
      }
      switch (event.key) {
        case 'ArrowRight': event.preventDefault(); move(index + 1); break;
        case 'ArrowLeft': event.preventDefault(); move(index - 1); break;
        case 'Home': event.preventDefault(); move(0); break;
        case 'End': event.preventDefault(); move(buttons.length - 1); break;
        case 'Enter': case ' ': event.preventDefault(); actions.focus(tab.id); actions.select(tab.id); break;
      }
    });
    if (tab.kind !== 'builtin') {
      // Dropped on another page's tab, it takes that place. Pinned pages stay ahead of
      // the others (the host keeps them so), so each moves only among its own kind;
      // Overview and All Wall neither drag nor take a drop.
      sortable(node, { kind: 'member', list: tab.pinned ? 'tabs:pinned' : 'tabs', id: tab.id }, (from, to) => {
        const target = pages.tabs.findIndex((t) => t.id === to);
        if (target < 0) return;
        actions.focus(from);
        actions.reorder(from, target);
      });
      // Coming from the left it lands after this tab (it takes this place and this one
      // moves left): the line goes on the right edge.
      node.addEventListener('dragover', () => {
        const from = pages.tabs.findIndex((t) => t.id === draggedId());
        node.classList.toggle('drop-after', from >= 0 && from < index);
      });
    }
    buttons.push(node);
    item.append(node);
    if (tab.pinned) item.append(text('span', ' 📌', 'pin-mark'));
    if (tab.closable) {
      const close = button('×', `Close ${tab.label}`, () => {
        const next = pages.tabs[index + 1] ?? pages.tabs[index - 1];
        if (selected && next) actions.focus(next.id);
        actions.close(tab.id);
      }, 'close');
      close.tabIndex = -1;
      item.append(close);
    }
    list.append(item);
  });

  // Small icon buttons instead of a page dropdown and a worded New page button: the tab
  // row keeps the room. Go to page opens VS Code's searchable list of every page.
  const goTo = button('', 'Go to page…', actions.goToPage, 'go-to-page icon-button');
  const chevron = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  chevron.setAttribute('viewBox', '0 0 16 16');
  chevron.setAttribute('width', '14');
  chevron.setAttribute('height', '14');
  chevron.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  path.setAttribute('d', 'M4 6l4 4 4-4');
  path.setAttribute('fill', 'none');
  path.setAttribute('stroke', 'currentColor');
  path.setAttribute('stroke-width', '1.5');
  path.setAttribute('stroke-linecap', 'round');
  chevron.append(path);
  goTo.append(chevron);
  goTo.title = `Go to page… (${MOD}1–${MOD}9 jump directly)`;
  const add = button('+', 'New page', actions.newPage, 'new-page icon-button');
  add.title = 'New page';
  const keys = button('', 'Keyboard shortcuts', actions.help, 'shortcuts-button icon-button');
  keys.append(keyboardIcon());
  keys.title = 'Keyboard shortcuts (?)';
  overflowHints(list);
  return element('nav', 'tabs', [list, keys, goTo, add]);
}

/** How much of the row's left edge the fixed tabs cover. */
export function fixedWidth(list: HTMLElement): number {
  return [...list.querySelectorAll<HTMLElement>('.tab-item.fixed')].reduce((sum, item) => sum + item.offsetWidth, 0);
}

/** The tab row has no scrollbar (VS Code draws one over the labels): the wheel scrolls
 * it sideways and a faded edge says more tabs are that way. */
function hint(list: HTMLElement): void {
  // Each fixed tab sits after the ones before it; the fade and keyboard scrolling start after them.
  let left = 0;
  for (const item of list.querySelectorAll<HTMLElement>('.tab-item.fixed')) {
    item.style.left = `${left}px`;
    left += item.offsetWidth;
  }
  list.style.setProperty('--fixed', `${left}px`);
  const max = list.scrollWidth - list.clientWidth;
  list.classList.toggle('more-left', list.scrollLeft > 1);
  list.classList.toggle('more-right', list.scrollLeft < max - 1);
}

/** Recompute the faded edges (after a resize: no scroll event comes then). */
export function refreshTabHints(root: ParentNode): void {
  for (const list of root.querySelectorAll<HTMLElement>('.tablist')) hint(list);
}

function overflowHints(list: HTMLElement): void {
  const update = () => hint(list);
  list.addEventListener('scroll', update, { passive: true });
  list.addEventListener('wheel', (event) => {
    if (list.scrollWidth <= list.clientWidth || event.deltaX !== 0 || event.deltaY === 0) return;
    event.preventDefault();
    list.scrollLeft += event.deltaY;
  }, { passive: false });
  requestAnimationFrame(update);
}
