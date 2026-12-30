/** Drag-and-drop and keyboard reordering for group sections and their members. An item
 * moves only within its own list (a member within its section, a group among groups);
 * the result is the whole new order, sent to the host by the caller. */
import { element } from './dom';

export type Item = { kind: 'group' | 'member'; list: string; id: string };

/** `list` with the entry at `from` moved to `to`. */
export function moved<T>(list: readonly T[], from: number, to: number): T[] {
  const out = [...list];
  if (from < 0 || from >= out.length || to < 0 || to >= out.length || from === to) return out;
  const [entry] = out.splice(from, 1);
  out.splice(to, 0, entry);
  return out;
}

let dragging: Item | null = null;
/** The ID being dragged by `sortable`, if any (for a target to show where it lands). */
export const draggedId = (): string | null => dragging?.id ?? null;
const same = (a: Item | null, b: Item) => a !== null && a.kind === b.kind && a.list === b.list && a.id !== b.id;

/** Make `node` draggable as `item`, and a drop target for its siblings; `drop` gets the
 * dragged ID and this one's. A thin line shows where it will land. */
export function sortable(node: HTMLElement, item: Item, drop: (from: string, to: string) => void): void {
  node.draggable = true;
  node.classList.add('sortable');
  node.addEventListener('dragstart', (event) => {
    event.stopPropagation();
    dragging = item;
    event.dataTransfer?.setData('text/plain', item.id);
    if (event.dataTransfer) event.dataTransfer.effectAllowed = 'move';
    node.classList.add('dragging');
  });
  node.addEventListener('dragend', () => {
    dragging = null;
    node.classList.remove('dragging');
    for (const marked of document.querySelectorAll('.drop-target')) marked.classList.remove('drop-target');
  });
  node.addEventListener('dragover', (event) => {
    if (!same(dragging, item)) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
    node.classList.add('drop-target');
  });
  node.addEventListener('dragleave', () => node.classList.remove('drop-target'));
  node.addEventListener('drop', (event) => {
    if (!same(dragging, item)) return;
    event.preventDefault();
    event.stopPropagation();
    node.classList.remove('drop-target');
    const from = dragging!.id;
    dragging = null;
    drop(from, item.id);
  });
}

/** Alt+Shift+↑/← moves the item earlier, Alt+Shift+↓/→ later. */
export function keyboardMove(handle: HTMLElement, move: (delta: -1 | 1) => void): void {
  handle.addEventListener('keydown', (event) => {
    if (!event.altKey || !event.shiftKey) return;
    const delta = event.key === 'ArrowUp' || event.key === 'ArrowLeft' ? -1
      : event.key === 'ArrowDown' || event.key === 'ArrowRight' ? 1 : 0;
    if (!delta) return;
    event.preventDefault();
    event.stopPropagation();
    move(delta);
  });
  handle.setAttribute('aria-keyshortcuts', 'Alt+Shift+ArrowUp Alt+Shift+ArrowDown');
}

/** A small grip that marks something as draggable (decoration; the row or card drags). */
export function grip(): HTMLElement {
  const node = element('span', 'grip');
  node.setAttribute('aria-hidden', 'true');
  node.textContent = '⋮⋮';
  return node;
}
