/** Search on a page (the Overview and the walls): a box whose text highlights the matching
 * rows or cards and hides nothing. Each row or card is stamped with its search text when it
 * is built (`data-search`), so a column the user hid still matches. */
import type { Checkout, Repository } from '../src/backend/contracts';
import { element, selectOnFocus, text } from './dom';

/** The search terms: the query split on spaces, lower-cased. */
export function searchTerms(query: string): string[] {
  return query.toLowerCase().split(/\s+/).filter(Boolean);
}

/** Marks a search field as a commit ID; a character no one types (PR numbers start `#`). */
export const HASH = '\u0001';

/** True when every term appears in the fields (an empty query matches everything). A term
 * cannot straddle two fields, because the fields are joined with a newline. */
export function matchesSearch(fields: readonly string[], terms: readonly string[]): boolean {
  if (!terms.length) return true;
  // A field marked with HASH is a commit ID: found by its start (four digits or more), not by any run
  // of digits inside it, so words like `add` do not match hashes.
  const lines = fields.join('\n').toLowerCase().split('\n');
  const hashes = lines.filter((line) => line.startsWith(HASH)).map((line) => line.slice(1));
  const haystack = lines.filter((line) => !line.startsWith(HASH)).join('\n');
  return terms.every((term) => haystack.includes(term)
    || (/^[0-9a-f]{4,}$/.test(term) && hashes.some((hash) => hash.startsWith(term))));
}

/** The search text of a row or card: its fields, one per line. */
export const searchKey = (fields: readonly string[]): string => fields.join('\n');

/** The commit subjects a row or card can match: the commit the superproject records (not for a
 * worktree, which has no pointer of its own), the unpushed commits, and the newest merged pull
 * requests. Each becomes one search field; the unpushed ones are also shown as lines. */
export function subjectFields(repo: Repository, checkout: Checkout | undefined): string[] {
  const fields: string[] = [];
  if (repo.pointer?.state === 'exact' && checkout?.kind !== 'worktree') fields.push(repo.pointer.value.subject);
  if (checkout?.unpushed.state === 'exact') fields.push(...checkout.unpushed.value.recent.map((c) => c.subject));
  if (checkout?.pullRequests.state === 'exact') fields.push(...checkout.pullRequests.value.recent.map((pr) => pr.subject));
  return fields;
}

/** The exact branch name of a checkout, or '' when it has none. */
export const branchName = (checkout: Checkout | undefined): string => {
  const branch = checkout?.branch;
  return branch?.state === 'exact' ? branch.value : '';
};

/** The rows of a card's graph that may not be painted: their search text, and how to scroll
 * the graph to one of them (which paints it). */
type Lines = { keys: readonly string[]; show(index: number): void };
const unpainted = new WeakMap<Element, Lines>();
export function registerLines(holder: Element, lines: Lines): void {
  unpainted.set(holder, lines);
}

/** The first row of `node`'s graph that holds every term, painted or not; -1 when none. */
function lineOf(node: Element, terms: readonly string[]): number {
  const holder = node.querySelector('.card-graph');
  return (holder && unpainted.get(holder)?.keys.findIndex((key) => matchesSearch([key], terms))) ?? -1;
}

/** Highlights the shown nodes under `scope` (matching `selector`) whose search text holds
 * every term, or that hold a highlighted line (matching `lines`). A hit inside a collapsed
 * `<details>` opens it, so the matching line is seen. Returns how many are highlighted. */
export function markSearch(scope: ParentNode, selector: string, query: string, lines = ''): number {
  const terms = searchTerms(query);
  let hits = 0;
  for (const node of scope.querySelectorAll<HTMLElement>(selector)) {
    const hit = terms.length > 0 && node.closest('[hidden]') === null
      && (matchesSearch([node.dataset.search ?? ''], terms) || (lines !== '' && (node.querySelector(`${lines}.search-hit`) !== null || lineOf(node, terms) >= 0)));
    node.classList.toggle('search-hit', hit);
    if (hit) {
      hits += 1;
      node.closest('details')?.setAttribute('open', '');
    }
  }
  return hits;
}

/** The query the visible search box holds. Rows painted later (a card's graph repaints as it
 * scrolls) are marked with it. */
let liveQuery = '';
export function setSearchQuery(query: string): void {
  liveQuery = query;
}
export const searchQuery = (): string => liveQuery;

/** The search box. Typing marks in place (the box keeps its focus); `store` keeps the query
 * for the next render. The status beside it counts the highlighted nodes; `lines` (optional)
 * highlights the matching lines inside them without counting them. */
export function searchBox(query: string, scope: HTMLElement, selector: string, store: (query: string) => void,
  lines = ''): HTMLElement {
  const input = element('input', 'page-search-input');
  input.type = 'search';
  input.value = query;
  input.placeholder = 'Search repositories and branches';
  input.setAttribute('aria-label', 'Search repositories and branches');
  input.dataset.focusKey = 'page-search';
  selectOnFocus(input);
  const status = text('span', '', 'muted');
  status.setAttribute('aria-live', 'polite');
  const control = element('div', 'page-search', [input, status]);
  /** A card's matching row that is not painted: scroll its graph there first. */
  const showLine = (node: HTMLElement) => {
    const terms = searchTerms(input.value);
    if (!lines || node.querySelector('[data-search].search-hit')) return;
    const at = lineOf(node, terms);
    const holder = node.querySelector('.card-graph');
    if (at >= 0 && holder) unpainted.get(holder)!.show(at);
  };
  // Bring a match into view, only when it is out of it (or under the sticky header).
  const reveal = (node: HTMLElement) => {
    showLine(node);
    const box = node.getBoundingClientRect();
    if (box.top < 60 || box.bottom > window.innerHeight) node.scrollIntoView({ block: 'center' });
    node.querySelector<HTMLElement>('[data-search].search-hit')?.scrollIntoView({ block: 'nearest' });
  };
  // Enter and Shift+Enter step through the highlighted rows and cards, in page order.
  let current = -1;
  const stops = () => [...scope.querySelectorAll<HTMLElement>(selector)].filter((n) => n.classList.contains('search-hit'));
  const step = (direction: 1 | -1) => {
    const nodes = stops();
    if (!nodes.length) return;
    current = current < 0 ? (direction > 0 ? 0 : nodes.length - 1) : (current + direction + nodes.length) % nodes.length;
    for (const old of scope.querySelectorAll('.search-current')) old.classList.remove('search-current');
    const node = nodes[current];
    node.classList.add('search-current');
    showLine(node);
    node.scrollIntoView({ block: 'nearest' });
    // A card whose graph holds the matching line brings that line into its scroll view too.
    node.querySelector<HTMLElement>('[data-search].search-hit')?.scrollIntoView({ block: 'nearest' });
    status.textContent = `${current + 1} of ${nodes.length} matches`;
  };
  const report = (value: string) => {
    setSearchQuery(value);
    current = -1;
    for (const old of scope.querySelectorAll('.search-current')) old.classList.remove('search-current');
    if (lines) markSearch(scope, lines, value);
    const hits = markSearch(scope, selector, value, lines);
    status.textContent = !searchTerms(value).length ? '' : hits ? `${hits} match${hits === 1 ? '' : 'es'}` : 'No matches';
  };
  report(query);
  input.addEventListener('input', () => {
    store(input.value);
    report(input.value);
    // Typing goes to the first match, and every matching card shows its matching row. Only
    // typing: a redraw must not move anything.
    const found = stops();
    for (const node of found) showLine(node);
    if (found[0]) reveal(found[0]);
  });
  input.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      // Esc clears the text (when there is any) and leaves the box, on every page.
      event.preventDefault();
      if (input.value) {
        input.value = '';
        input.dispatchEvent(new Event('input'));
      }
      input.blur();
    } else if (event.key === 'Enter' && searchTerms(input.value).length) {
      event.preventDefault();
      step(event.shiftKey ? -1 : 1);
    }
  });
  return control;
}
