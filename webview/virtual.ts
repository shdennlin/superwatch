/** The repository page's commit table, drawing only the rows near the view. A long history
 * costs the same to redraw as a short one; padding keeps the height of every row, so the
 * scroll bar and the saved scroll positions are those of the whole table. Rows that are
 * not drawn are not in the DOM: go to them through `commitTable()`, never by querying. */
import type { History } from '../src/backend/contracts';
import { layout } from '../src/graph/layout';
import { DETAILS_ROWS, renderGraph, rowHeight, type GraphOptions } from './graph';

/** Rows drawn beyond the view on each side, and how near its edge the view may get. */
const OVERSCAN = 40;
const MARGIN = 15;
/** Rows drawn before the table is on screen and its view is known. */
const INITIAL = 100;

export interface CommitTable {
  /** The table's commits in row order, drawn or not. */
  readonly oids: readonly string[];
  readonly selected: string | null;
  has(oid: string): boolean;
  /** The commit's row. With `block`, it is drawn if needed and scrolled into view;
   * without, `null` when it is not drawn now. */
  reveal(oid: string, block?: ScrollLogicalPosition): HTMLButtonElement | null;
  /** The commit whose row has the focus, also while that row is scrolled out of the DOM. */
  focused(): string | null;
  /** Keep the focus for a row that is not drawn; it gets it back once drawn. */
  hold(oid: string): void;
  /** Draw the rows now in view. */
  sync(): void;
}

const tables = new WeakMap<Element, CommitTable>();

export function commitTable(root: ParentNode = document): CommitTable | null {
  const node = root.querySelector('.history[data-virtual]');
  return node ? tables.get(node) ?? null : null;
}

// One pair of listeners for whichever table is on screen (tables come and go with redraws).
// Scroll does not bubble: capture hears the table's own scroll and the page's.
document.addEventListener('scroll', () => commitTable()?.sync(), { capture: true, passive: true });
window.addEventListener('resize', () => commitTable()?.sync());

/** `renderGraph` for `options.start`…`options.end`, drawing only a window of those rows.
 * Fires `rows-painted` on the table when the window moves. */
export function renderVirtualGraph(history: History, options: GraphOptions): HTMLElement {
  const full = layout(history.commits);
  const { start, end } = options;
  const oids = history.commits.slice(start, end).map((c) => c.oid);
  const index = new Map(oids.map((oid, i) => [oid, start + i]));
  const row = rowHeight();
  const selected = options.selected !== null && options.details !== undefined ? index.get(options.selected) ?? -1 : -1;
  const gap = selected >= 0 ? DETAILS_ROWS * row : 0;
  let from = start;
  let to = Math.min(end, start + INITIAL);
  let held: string | null = null;
  /** The open panel, kept while its row is out of the window, and where its sides were scrolled. */
  let panel: HTMLElement | null = null;
  let panelAt: number[] = [];
  const sides = () => [...(panel?.querySelectorAll<HTMLElement>('.meta, .files') ?? [])];

  const draw = () => {
    const graph = renderGraph(history, { ...options, start: from, end: to, layout: full, total: end - start,
      onStep: (oid, delta) => {
        const next = oids[index.get(oid)! - start + delta];
        if (next) table.reveal(next, 'nearest')?.focus({ preventScroll: true });
      } });
    const body = graph.querySelector<HTMLElement>(':scope > .history-body')!;
    // A panel above the window still takes its room, and so does one below it.
    const above = (from - start) * row + (selected >= 0 && selected < from ? gap : 0);
    body.style.paddingTop = `${above}px`;
    body.style.paddingBottom = `${(end - to) * row + (selected >= to ? gap : 0)}px`;
    body.querySelector<SVGElement>(':scope > svg.lanes')!.style.top = `${above}px`;
    // A screen reader hears the row's place in the whole table, not in the window.
    for (const node of body.querySelectorAll<HTMLElement>('button.commit')) {
      node.parentElement!.setAttribute('aria-setsize', String(end - start));
      node.parentElement!.setAttribute('aria-posinset', String(index.get(node.dataset.oid!)! - start + 1));
    }
    return { graph, body };
  };
  const first = draw();
  const container = first.graph;
  // Set from the whole table: the window drawn first may not reach the selected row.
  container.style.setProperty('--details-h', `${gap}px`);
  panel = first.body.querySelector<HTMLElement>('li.details-row');
  const body = () => container.querySelector<HTMLElement>(':scope > .history-body')!;
  const drawn = (oid: string) => [...body().querySelectorAll<HTMLButtonElement>('button.commit')].find((b) => b.dataset.oid === oid) ?? null;

  const paint = (nextFrom: number, nextTo: number) => {
    from = nextFrom;
    to = nextTo;
    const old = body();
    const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const focusedRow = active && old.contains(active) && active.classList.contains('commit') ? active.dataset.oid! : null;
    const focusedInPanel = active && panel?.contains(active) ? active : null;
    if (panel?.isConnected) panelAt = sides().map((n) => n.scrollTop);
    const next = draw().body;
    const fresh = next.querySelector<HTMLElement>('li.details-row');
    if (fresh && panel) fresh.replaceWith(panel); // the same node: its state comes along
    else panel ??= fresh;
    old.replaceWith(next);
    if (panel?.isConnected) sides().forEach((n, i) => { n.scrollTop = panelAt[i] ?? 0; });
    if (focusedRow) table.hold(focusedRow);
    else if (focusedInPanel?.isConnected) focusedInPanel.focus({ preventScroll: true });
    else if (focusedInPanel) container.focus({ preventScroll: true });
    if (held !== null && document.activeElement === container) {
      const back = drawn(held);
      if (back) { held = null; back.focus({ preventScroll: true }); }
    }
    container.dispatchEvent(new CustomEvent('rows-painted', { bubbles: true }));
  };
  const around = (at: number) => paint(Math.max(start, at - OVERSCAN), Math.min(end, at + OVERSCAN + 1));

  const table: CommitTable = {
    oids,
    selected: options.selected,
    has: (oid) => index.has(oid),
    reveal(oid, block) {
      const at = index.get(oid);
      if (at === undefined) return null;
      let node = drawn(oid);
      if (!node && block) {
        around(at);
        node = drawn(oid);
      }
      if (block) node?.scrollIntoView({ block });
      if (block) table.sync();
      // A redraw around the new view may have replaced the row.
      return block ? drawn(oid) : node;
    },
    focused() {
      const active = document.activeElement;
      if (active === container) return held;
      return active instanceof HTMLElement && active.classList.contains('commit') && container.contains(active) ? active.dataset.oid! : null;
    },
    hold(oid) {
      const node = drawn(oid);
      if (node) { held = null; node.focus({ preventScroll: true }); return; }
      held = oid;
      container.focus({ preventScroll: true });
    },
    sync() {
      if (!container.isConnected) return;
      const box = container.getBoundingClientRect();
      const rows = body().getBoundingClientRect();
      // What the table's own scroll and the page's both leave visible.
      const top = Math.max(box.top, 0) - rows.top;
      const bottom = Math.min(box.bottom, window.innerHeight) - rows.top;
      if (bottom <= Math.max(top, 0)) return;
      const rowAt = (y: number) => {
        let at = start + y / row;
        if (selected >= 0) {
          const below = (selected - start + 1) * row;
          if (y > below) at = y > below + gap ? start + (y - gap) / row : selected + 1;
        }
        return Math.min(end, Math.max(start, Math.floor(at)));
      };
      const seenFrom = rowAt(top);
      const seenTo = Math.min(end, rowAt(bottom) + 1);
      if ((from > start && seenFrom - from < MARGIN) || (to < end && to - seenTo < MARGIN)) {
        paint(Math.max(start, seenFrom - OVERSCAN), Math.min(end, seenTo + OVERSCAN));
      }
    },
  };
  container.dataset.virtual = '';
  // Holds the focus while the focused row is not drawn.
  container.tabIndex = -1;
  tables.set(container, table);
  return container;
}
