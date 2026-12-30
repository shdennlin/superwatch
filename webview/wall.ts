/** Wall: one card per repository occurrence (All Wall) or per selected source (custom
 * wall), in hierarchy order, each with a compact status header and a mini graph.
 * Cards never disappear to fit; the grid scrolls. */
import type { Checkout, Repository, Snapshot } from '../src/backend/contracts';
import { CARD_HEIGHTS, historyFor, WALL_COLUMNS_MAX, type CardHeight, type PageView, type Sections } from '../src/pages/model';
import type { HistoryMessageEntry } from '../src/protocol';
import { graphWindow } from '../src/graph/window';
import { button, element, text } from './dom';
import { branchName, markSearch, registerLines, searchBox, searchKey, searchQuery, setSearchQuery, subjectFields } from './search';
import { hostLink } from './hostlink';
import { CARD_FONT_DELTA, ageNode, commitKey, fitLaneColumn, type GraphOptions, reachable, renderGraph, rowHeight, worktreeMark, worktreePopover } from './graph';
import { aheadBehind, arrange, compareButtons, pointerSummary, wireGroup, wireMember, type Section, type SectionMember, sectionTone, sectionToggle, statusMarks, treeOrder, type Arrangement } from './overview';
import type { GitHubView } from '../src/github';
import { branchPill } from './branch-colors';
import { controls } from './repository';
import { linkedWorktrees, worktreeBadgesByBranch } from './worktrees';

export type WallCard =
  | { kind: 'repository'; repo: Repository; checkout: Checkout | null; label: string }
  | { kind: 'unavailable'; label: string };

export interface WallActions {
  open(repoId: string, checkoutId: string | null): void;
  /** The checkout's hosted repository in the browser (cards with a hosted remote offer it). */
  openRepositoryOnHost?(repoId: string, checkoutId: string): void;
  /** Open the repository page on one commit of a card's graph. */
  openCommit?(repoId: string, checkoutId: string, oid: string): void;
  setMode(mode: 'recent' | 'pointer'): void;
  setCount(count: number): void;
  /** Card columns (0 = as many as fit) and card height, saved with the page. */
  setLayout?(columns: number, height: CardHeight): void;
  /** Load more recent history for one card. */
  loadMore?(repoId: string, checkoutId: string, generation: number): void;
  /** Compare this card's branch with its base, or with a branch to pick. */
  compare?(repoId: string, checkoutId: string, pick: boolean): void;
  /** How tall a card's graph area was last time (kept across reloads), in pixels. */
  knownHeight?(checkoutId: string): number | undefined;
}

/** Pixels from a card graph's left edge where the wheel scrolls the card (its lanes). */
export const CARD_GUTTER = 56;
/** The history (generation, length, token) a card last asked more for. */
const askedMore = new Map<string, string>();

/** A card's mini graph that scrolls only on purpose: the wheel scrolls the page, except
 * over the graph's lane column (left edge, with a visible scrollbar there) or with
 * Alt held. Then the card keeps the wheel, also at its top and end (the page does not
 * move); at the end it loads more history. */
/** The rows of a card's history as painted so far, and how to paint another range. */
type Windowing = { total: number; start: number; end: number; paint(start: number, end: number): HTMLElement };

/** Rows painted beyond a card's viewport on each side, so a scroll meets painted rows. */
const CARD_OVERSCAN = 24;

/** Place a windowed graph among the full history: its rows and lanes start at row `start`
 * and the body keeps the height of all `total` rows, so the card scrolls through all of them. */
function placeWindow(graph: HTMLElement, start: number, end: number, total: number): HTMLElement {
  const row = rowHeight(CARD_FONT_DELTA);
  const body = graph.querySelector<HTMLElement>(':scope > .history-body');
  body?.style.setProperty('padding-top', `${start * row}px`);
  body?.style.setProperty('padding-bottom', `${(total - end) * row}px`);
  body?.querySelector<SVGElement>(':scope > svg.lanes')?.style.setProperty('top', `${start * row}px`);
  return graph;
}

/** A card's graph and its scroll bar. With `windowing`, a scroll near the edge of the painted
 * rows repaints this card's rows only (the rest of the page is left alone). */
function cardGraph(initial: HTMLElement, entry: HistoryMessageEntry, more: (() => void) | null,
  windowing: Windowing | null, keys: readonly string[]): HTMLElement {
  const thumb = element('span', 'card-thumb');
  const bar = element('span', 'card-scrollbar', [thumb]);
  bar.setAttribute('aria-hidden', 'true');
  const box = element('div', 'card-graph', [initial, bar]);
  markSearch(initial, '.commit[data-search]', searchQuery());
  let win = windowing ? { start: windowing.start, end: windowing.end } : null;
  // The graph element is replaced when its rows are repainted: always ask the box for it.
  const current = () => box.querySelector<HTMLElement>(':scope > .history')!;
  registerLines(box, { keys, show: (index) => {
    current().scrollTop = index * rowHeight(CARD_FONT_DELTA);
    update();
  } });
  const update = () => {
    let graph = current();
    if (windowing && win) {
      const row = rowHeight(CARD_FONT_DELTA);
      const first = Math.floor(graph.scrollTop / row);
      const last = Math.ceil((graph.scrollTop + graph.clientHeight) / row);
      const margin = CARD_OVERSCAN / 2;
      if ((win.start > 0 && first - win.start < margin) || (win.end < windowing.total && win.end - last < margin)) {
        const start = Math.max(0, first - CARD_OVERSCAN);
        const end = Math.min(windowing.total, last + CARD_OVERSCAN);
        const top = graph.scrollTop;
        const next = windowing.paint(start, end);
        graph.replaceWith(next);
        markSearch(next, '.commit[data-search]', searchQuery());
        next.scrollTop = top;
        win = { start, end };
        graph = next;
      }
    }
    // Only the lanes of the rows in view take room from the text.
    fitLaneColumn(graph);
    const overflow = graph.scrollHeight - graph.clientHeight;
    box.classList.toggle('scrollable', overflow > 1 || more !== null);
    const size = graph.scrollHeight ? Math.max(16, graph.clientHeight * graph.clientHeight / graph.scrollHeight) : 0;
    thumb.style.height = `${size}px`;
    thumb.style.transform = `translateY(${overflow > 0 ? (graph.scrollTop / overflow) * (graph.clientHeight - size) : 0}px)`;
  };
  const armed = (event: MouseEvent) => event.altKey || event.clientX - box.getBoundingClientRect().left < CARD_GUTTER;
  box.addEventListener('pointermove', (event) => box.classList.toggle('armed', armed(event)));
  box.addEventListener('pointerleave', () => box.classList.remove('armed'));
  // Captured on the box: scroll events do not bubble, and the graph element changes.
  box.addEventListener('scroll', (event) => {
    if ((event.target as Element).classList.contains('history')) update();
  }, { capture: true, passive: true });
  box.addEventListener('wheel', (event) => {
    if (!armed(event) || event.deltaY === 0) return; // the page scrolls
    // Armed, the card owns the wheel: at its top or end the page stays put.
    event.preventDefault();
    const graph = current();
    const max = graph.scrollHeight - graph.clientHeight;
    if (event.deltaY > 0 && graph.scrollTop >= max - 1) {
      more?.(); // at the end: ask for more history
      return;
    }
    graph.scrollTop = Math.min(max, Math.max(0, graph.scrollTop + event.deltaY));
  }, { passive: false });
  requestAnimationFrame(update);
  box.dataset.generation = String(entry.generation);
  return box;
}

const HEIGHT_LABELS: Record<CardHeight, string> = { small: 'Small', medium: 'Medium', large: 'Large' };

/** Columns and card height for a wall page. */
function layoutControls(view: PageView, set: (columns: number, height: CardHeight) => void): HTMLElement {
  const columns = element('select', 'dropdown');
  columns.id = `wall-columns-${++layoutSequence}`;
  for (let n = 0; n <= WALL_COLUMNS_MAX; n++) {
    const option = element('option');
    option.value = String(n);
    option.textContent = n === 0 ? 'Auto' : String(n);
    option.selected = view.wallColumns === n;
    columns.append(option);
  }
  columns.addEventListener('change', () => set(Number(columns.value), view.cardHeight));
  const columnsLabel = text('label', 'Columns');
  columnsLabel.setAttribute('for', columns.id);
  const height = element('select', 'dropdown');
  height.id = `wall-height-${layoutSequence}`;
  for (const value of CARD_HEIGHTS) {
    const option = element('option');
    option.value = value;
    option.textContent = HEIGHT_LABELS[value];
    option.selected = view.cardHeight === value;
    height.append(option);
  }
  height.addEventListener('change', () => set(view.wallColumns, height.value as CardHeight));
  const heightLabel = text('label', 'Card height');
  heightLabel.setAttribute('for', height.id);
  return element('div', 'wall-layout', [element('span', 'tool', [columnsLabel, columns]), element('span', 'tool', [heightLabel, height])]);
}
let layoutSequence = 0;

/** "⧉ 2": the linked worktrees of a repository, listed on hover or focus. */
function worktreeCount(linked: ReturnType<typeof linkedWorktrees>): HTMLElement {
  const n = linked.length;
  const node = element('span', 'worktree-count has-popover', [
    worktreeMark() as unknown as Node,
    text('span', String(n), 'count'),
    text('span', n === 1 ? 'worktree' : 'worktrees', 'wt-word'),
    worktreePopover(linked),
  ]);
  node.tabIndex = 0;
  node.setAttribute('aria-label', `${n} linked worktree${n === 1 ? '' : 's'}: ${linked.map((w) => `${w.name}${w.branch ? ` on ${w.branch}` : ' (detached HEAD)'}`).join('; ')}`);
  return node;
}

/** All Wall cards: every occurrence, root and nesting included, main checkouts only. */
export function allWallCards(snapshot: Snapshot): WallCard[] {
  return treeOrder(snapshot).map(({ repo }) => ({
    kind: 'repository', repo, checkout: repo.checkouts.find((c) => c.kind === 'main') ?? null,
    label: repo.relativePath,
  }));
}

type Chip = [label: string, tone: string];

function statusChips(checkout: Checkout): (Chip | HTMLElement)[] {
  const chips: (Chip | HTMLElement)[] = [];
  const b = checkout.branch;
  const detached = b.state === 'unavailable' && b.reason === 'detached';
  if (b.state === 'exact' || detached) chips.push(branchPill(b.state === 'exact' ? b.value : null, 'chip status-line branch'));
  else chips.push(['branch unknown', 'muted']);
  const s = checkout.status;
  if (s.state === 'exact') {
    const marks = statusMarks(s.value);
    chips.push(element('span', `chip status-line status${s.value.conflicts ? ' error' : ''}`, [marks]));
  } else chips.push([`status ${s.state}`, 'muted']);
  return chips;
}

/** The status marks for the card's title row (`✓`, `+3 !15 ?4`, or why unknown). */
function statusNode(checkout: Checkout): HTMLElement {
  const s = checkout.status;
  if (s.state !== 'exact') {
    const node = text('span', 'status ?', 'muted');
    node.title = `Status ${s.state}: ${s.message}`;
    return node;
  }
  return element('span', `status${s.value.conflicts ? ' error' : ''}`, [statusMarks(s.value)]);
}

/** Ahead/behind the integration base, for the card's title row: just the counts (the
 * base ref is in the tooltip and the accessible name). */
function baseCounts(checkout: Checkout): HTMLElement {
  const base = checkout.base;
  if (base.state !== 'exact') {
    const node = text('span', 'base ?', 'head-stat base muted');
    node.title = `Base ${base.state}: ${base.message}`;
    return node;
  }
  const ref = base.value.ref.replace(/^refs\/remotes\//, '');
  const node = element('span', 'head-stat base', [aheadBehind(base.value)]);
  node.title = `Ahead/behind ${ref} (the integration base)`;
  node.setAttribute('aria-label', `${base.value.ahead} ahead of and ${base.value.behind} behind ${ref}`);
  return node;
}

/** The pointer verdict, short: the pointer's diamond, ✓ / ✗ / ?, and how far the
 * checkout moved (`◇✓ ↑31`); everything else is in the tooltip. Only "not on base"
 * keeps its words: it is the one that needs action. */
function pointerChip(repo: Repository, checkout: Checkout): HTMLElement {
  if (repo.pointer !== null && repo.pointer.state !== 'exact') {
    const chip = text('span', `◇ ${repo.pointer.state}`, 'chip status-line pointer warning');
    chip.title = `Recorded pointer: ${repo.pointer.message}`;
    chip.setAttribute('aria-label', `pointer ${repo.pointer.state}: ${repo.pointer.message}`);
    return chip;
  }
  const summary = pointerSummary(repo, checkout)!;
  const notOnBase = summary.glyph === '✗';
  const tail = notOnBase ? ` ${summary.text}` : summary.arrows ? ` ${summary.arrows}` : '';
  const chip = text('span', `◇${summary.glyph}${tail}`, `chip status-line pointer ${summary.tone}`);
  chip.title = `Recorded pointer\n${summary.title}`;
  chip.setAttribute('aria-label', `pointer: ${summary.words}`);
  return chip;
}

/** HEAD's short commit age for the title row (`3h`), from the card's loaded history (the
 * same HEAD the mini graph draws as the hollow node). Until then an empty slot of the same
 * width, so the title row does not change layout (or the card height) when it arrives. */
function headCommitAge(entry: HistoryMessageEntry | undefined): HTMLElement {
  const history = entry?.history;
  const head = history?.commits.find((c) => c.oid === history.checkoutOid);
  const node = head ? ageNode(head, 'head-age muted', 'HEAD committed') : element('span', 'head-age');
  if (!head) node.setAttribute('aria-hidden', 'true');
  node.dataset.slot = 'age';
  return node;
}

function miniGraph(card: Extract<WallCard, { kind: 'repository' }>, view: PageView,
  entry: HistoryMessageEntry | undefined, actions?: WallActions): HTMLElement {
  // The placeholder holds the room the graph will take (its height last time, else the row
  // count), so cards do not jump when it arrives.
  if (!entry || (entry.state === 'pending' && !entry.history)) {
    const placeholder = text('p', 'Loading history…', 'muted graph-placeholder');
    const known = card.checkout ? actions?.knownHeight?.(card.checkout.id) : undefined;
    if (known !== undefined) placeholder.style.height = `${known}px`;
    return placeholder;
  }
  if (entry.state === 'error' || !entry.history) return text('p', `History unavailable: ${entry.error?.message ?? ''}`, 'error');
  const history = entry.history;
  const oids = history.commits.map((c) => c.oid);
  const pointer = card.repo.pointer !== null && view.mode === 'pointer';
  // Defensive: a pointer-mode history without a pointer must not break the whole page.
  if (pointer && history.pointerOid === null) return text('p', 'Pointer not available for this history', 'muted');
  const window = pointer
    ? graphWindow(oids, { mode: 'pointer', pointer: history.pointerOid, radius: view.pointerRadius })
    // Recent mode shows every loaded row: scrolling a card loads more beyond the row count.
    : graphWindow(oids, { mode: 'recent', count: Math.max(view.recentCount, oids.length) });
  if (window.pointerOutsideScan) return text('p', 'Pointer outside the scanned history', 'muted');
  if (window.end === window.start) return text('p', 'No commits', 'muted');
  const options: GraphOptions = { start: window.start, end: window.end, pointerOid: history.pointerOid,
    checkoutOid: history.checkoutOid, selected: null, onSelect: () => undefined, interactive: false,
    ...(card.checkout && actions?.openCommit ? { onOpen: (oid: string) => actions.openCommit!(card.repo.id, card.checkout!.id, oid) } : {}),
    marks: { inHead: history.checkoutOid ? reachable(history.commits, [history.checkoutOid]) : null,
      headBranch: card.checkout?.branch.state === 'exact' ? card.checkout.branch.value : null,
      worktrees: worktreeBadgesByBranch(card.repo.checkouts) } };
  const checkout = card.checkout;
  const canMore = !pointer && history.continuation !== null && entry.state === 'ready' && checkout && actions?.loadMore;
  const more = canMore ? () => {
    const mark = `${entry.generation}:${oids.length}:${history.continuation}`;
    if (askedMore.get(checkout.id) === mark) return;
    askedMore.set(checkout.id, mark);
    actions.loadMore!(card.repo.id, checkout.id, entry.generation);
  } : null;
  const keys = history.commits.slice(window.start, window.end).map(commitKey);
  if (pointer) return cardGraph(renderGraph(history, options), entry, more, null, keys);
  // Recent: only the rows near the card's viewport are painted; scrolling paints the rest.
  const total = oids.length;
  const end = Math.min(total, Math.max(view.recentCount, 1) + CARD_OVERSCAN);
  const paint = (start: number, to: number) =>
    placeWindow(renderGraph(history, { ...options, start, end: to }), start, to, total);
  return cardGraph(paint(0, end), entry, more, { total, start: 0, end, paint }, history.commits.slice(0, total).map(commitKey));
}

/** Grouping for a wall: the arrangement, its "Group by" bar, and the data it needs. */
export type WallGrouping = { arrangement: Arrangement; bar: HTMLElement; snapshot: Snapshot; github: GitHubView;
  /** Columns the user hid in the Overview; the matching card chips hide too. */
  hidden?: ReadonlySet<string>;
  /** The page's search: its query and where a new one is kept. */
  search?: { query: string; store: (query: string) => void } };

export function renderWall(cards: WallCard[], view: PageView, sections: Sections,
  history: (repoId: string, checkoutId: string, pointerAvailable: boolean) => HistoryMessageEntry | undefined,
  actions: WallActions, grouping?: WallGrouping): HTMLElement {
  setSearchQuery(grouping?.search?.query ?? '');
  const newGrid = () => {
    const grid = element('div', `wall height-${view.cardHeight}`);
    grid.style.setProperty('--rows', String(view.mode === 'pointer' ? view.pointerRadius * 2 + 1 : view.recentCount));
    // A fixed column count; otherwise as many as fit.
    if (view.wallColumns > 0) grid.style.gridTemplateColumns = `repeat(${view.wallColumns}, minmax(0, 1fr))`;
    return grid;
  };
  const cardElement = (card: WallCard,
    order?: { section: Section; member: SectionMember }): HTMLElement => {
    const article = element('article', 'card');
    article.setAttribute('aria-label', `Repository ${card.label}`);
    article.dataset.search = card.kind === 'repository'
      ? searchKey([card.label, branchName(card.checkout ?? undefined), ...subjectFields(card.repo, card.checkout ?? undefined)]) : '';
    if (card.kind === 'repository' && card.checkout) article.dataset.checkout = card.checkout.id;
    // Right-click menu (webview/context in package.json): Compare with Base and Another Branch, for this checkout.
    if (card.kind === 'repository' && card.checkout) {
      article.dataset.vscodeContext = JSON.stringify({ webviewSection: 'checkout', repoId: card.repo.id, checkoutId: card.checkout.id });
    }
    const title = card.label === '.' ? '. (root)' : card.label;
    // The title opens the repository page, like Open.
    const head = element('div', 'card-head', [element('h3', '', [card.kind === 'repository'
      ? button(title, `Open ${card.label} page`, () => actions.open(card.repo.id, card.checkout?.id ?? null), 'card-title')
      : text('span', title)])]);
    const body = element('div', 'card-body');
    article.append(head, body);
    if (card.kind === 'unavailable') {
      body.append(text('p', 'This source is not in the current snapshot.', 'notice'));
      return article;
    }
    const { repo, checkout } = card;
    // The title is the keyboard target (one stop per card); Open is its mouse twin.
    // One title row: name, branch (cut with … when short of room), then on the right the
    // status, base counts and pointer, the attention flag and Open. When even that does
    // not fit, fitCardHeads() moves the branch and pointer to a second row (.card-sub).
    const hiddenColumns = grouping?.hidden ?? new Set<string>();
    const h3 = head.querySelector('h3')!;
    const right = element('span', 'head-right');
    if (checkout && sections.status && !hiddenColumns.has('branch')) {
      const first = statusChips(checkout)[0];
      const branch = first instanceof HTMLElement ? first : text('span', first[0], `chip status-line ${first[1]}`);
      branch.dataset.slot = 'branch';
      branch.title = `${branch.textContent}\n${branch.title}`;
      h3.after(branch);
    }
    if (checkout && sections.status) {
      if (!hiddenColumns.has('status')) right.append(statusNode(checkout));
      if (!hiddenColumns.has('base')) right.append(baseCounts(checkout));
      for (const stat of right.children) stat.classList.add('head-stat');
    }
    if (checkout && sections.pointer && !hiddenColumns.has('pointer')) {
      const pointer = pointerChip(repo, checkout);
      pointer.dataset.slot = 'pointer';
      right.append(pointer);
    }
    // How many linked worktrees the repository has; each one's branch and path on hover.
    if (sections.status) {
      const linked = linkedWorktrees(repo.checkouts);
      if (linked.length) right.append(worktreeCount(linked));
    }
    // How long ago HEAD was committed, once its history has the commit.
    if (checkout && sections.status) right.append(headCommitAge(history(repo.id, checkout.id, repo.pointer !== null)));
    if (checkout?.web && actions.openRepositoryOnHost) {
      // Like Open: the card's title is its one keyboard stop; this is the mouse's second link.
      const host = hostLink(checkout.web, card.label === '.' ? 'superproject' : card.label, () => actions.openRepositoryOnHost?.(repo.id, checkout.id));
      host.tabIndex = -1;
      // Moves to the second row with the branch and age when the title is crowded.
      host.dataset.slot = 'host';
      right.append(host);
    }
    if (checkout && checkout.branch.state === 'exact' && actions.compare) {
      // One button: the title row is crowded. Another branch is in the card's right-click menu.
      // (Without a readable base the one button is the branch picker.)
      const [compare] = compareButtons(checkout, (pick) => actions.compare?.(repo.id, checkout.id, pick), true, 'link ');
      compare.tabIndex = -1;
      right.append(compare);
    }
    const openLink = button('Open', `Open ${card.label}`, () => actions.open(repo.id, checkout?.id ?? null), 'link open');
    openLink.tabIndex = -1;
    right.append(openLink);
    head.append(right);
    const sub = element('div', 'card-sub');
    sub.hidden = true;
    head.after(sub);
    for (const issue of repo.issues) body.append(text('p', `⚠ ${issue.message}`, 'issue warning'));
    if (order && grouping) {
      wireMember(article, head.querySelector<HTMLElement>('.card-title')!, order.section, order.member, grouping.arrangement, new Set(byCheckout.keys()));
    }
    if (!checkout) return article;

    if (sections.graph) {
      if (view.mode === 'pointer' && repo.pointer === null) {
        body.append(text('p', 'recent (the root has no pointer)', 'muted'));
      }
      const area = miniGraph(card, view, history(repo.id, checkout.id, repo.pointer !== null), actions);
      // Measured after layout (see main.ts) so a reload can hold this height.
      if (!area.classList.contains('graph-placeholder')) area.dataset.graphArea = checkout.id;
      article.append(area);
    }
    return article;
  };
  const wall = element('div', 'wall-page');
  const bar = element('div', 'wall-controls');
  if (grouping) bar.append(grouping.bar);
  if (sections.graph) bar.append(controls({ pointerMode: true }, view, actions, false));
  if (actions.setLayout) bar.append(layoutControls(view, actions.setLayout));
  if (bar.childElementCount || grouping?.search) wall.append(bar);
  const arranged = grouping
    ? arrange(grouping.snapshot, grouping.arrangement.groupBy, grouping.arrangement.groups, grouping.github,
      grouping.arrangement.memberOrder) : null;
  // The search box goes last, once the cards exist: it counts and marks them.
  const finish = (): HTMLElement => {
    if (grouping?.search) {
      bar.append(searchBox(grouping.search.query, wall, 'article.card', grouping.search.store, '.card-graph .commit[data-search]'));
    }
    return wall;
  };
  if (!grouping || !arranged) {
    const grid = newGrid();
    for (const card of cards) grid.append(cardElement(card));
    wall.append(grid);
    return finish();
  }
  // Sections show only this page's cards; a card in several groups is in each.
  const byCheckout = new Map(cards.flatMap((c) => (c.kind === 'repository' && c.checkout ? [[c.checkout.id, c] as const] : [])));
  arranged.forEach((section, index) => {
    const members = section.members.flatMap((m) => {
      const card = m.checkout ? byCheckout.get(m.checkout.id) : undefined;
      return card ? [{ card, member: m }] : [];
    });
    const shown = { ...section, members: section.members.filter((m) => m.checkout && byCheckout.has(m.checkout.id)) };
    const open = !grouping.arrangement.collapsed.has(section.key);
    // A fieldset-like frame: the heading sits on the frame's top edge.
    const heading = element('h2', 'wall-section', [sectionToggle(shown, grouping.arrangement)]);
    if (!members.length) heading.append(text('span', ' empty', 'muted'));
    const block = element('section', `wall-group ${sectionTone(section, index)}`, [heading]);
    block.setAttribute('aria-label', section.label);
    block.dataset.section = section.key;
    wireGroup(block, heading.querySelector<HTMLElement>('.section-toggle')!, section, arranged, grouping.arrangement);
    if (open && members.length) {
      const grid = newGrid();
      for (const { card, member } of members) grid.append(cardElement(card, { section, member }));
      block.append(grid);
    }
    wall.append(block);
  });
  const unavailable = cards.filter((c) => c.kind === 'unavailable');
  if (unavailable.length) {
    const grid = newGrid();
    for (const card of unavailable) grid.append(cardElement(card));
    wall.append(grid);
  }
  return finish();
}

export function wallHistoryKey(repoId: string, checkoutId: string, pointerAvailable: boolean, view: PageView) {
  return historyFor(repoId, checkoutId, pointerAvailable, view);
}

/** Whether the card's name is too squeezed to stay on one line. */
function titleWraps(head: HTMLElement): boolean {
  const title = head.querySelector<HTMLElement>('.card-title');
  return title !== null && title.getBoundingClientRect().height > parseFloat(getComputedStyle(title).fontSize) * 1.6;
}

/** Each card's title row on one line when it fits (the branch may shrink to a few
 * characters); otherwise the branch and pointer move to a second row, and when the name
 * still wraps, the status and base counts too. Run after layout and whenever the card
 * width may have changed. */
export function fitCardHeads(root: ParentNode): void {
  // Writes and reads in separate passes, so the browser lays out once per pass for the
  // whole wall instead of once per card.
  const cards = [...root.querySelectorAll<HTMLElement>('.card-head')].flatMap((head) => {
    const sub = head.nextElementSibling as HTMLElement | null;
    return sub?.classList.contains('card-sub') ? [{ head, sub }] : [];
  });
  for (const { head, sub } of cards) {
    // Back to one row first.
    const h3 = head.querySelector('h3')!;
    const right = head.querySelector<HTMLElement>('.head-right');
    const branch = sub.querySelector<HTMLElement>('[data-slot="branch"]');
    const pointer = sub.querySelector<HTMLElement>('[data-slot="pointer"]');
    const age = sub.querySelector<HTMLElement>('[data-slot="age"]');
    if (branch) h3.after(branch);
    // The status and base counts (from either row) lead the right side, then the pointer.
    const stats = [...sub.querySelectorAll('.head-stat'), ...(right?.querySelectorAll('.head-stat') ?? [])];
    if (right) right.prepend(...stats, ...(pointer ? [pointer] : []));
    // The age goes back after the stats and pointer, before the flag and Open.
    if (age && right) right.insertBefore(age, [...right.children].find((n) => !n.matches('.head-stat, [data-slot]')) ?? null);
    // The host link goes back before Open.
    const host = sub.querySelector<HTMLElement>('[data-slot="host"]');
    const open = right?.querySelector('.open');
    if (host && right && open) right.insertBefore(host, open);
    head.classList.remove('stacked');
    sub.hidden = true;
  }
  const crowded = cards.map(({ head }) => {
    // Fits: nothing overflows, and the branch (if cut at all) keeps about six characters.
    const inRow = head.querySelector<HTMLElement>('[data-slot="branch"]');
    const branchTooShort = inRow !== null && inRow.scrollWidth > inRow.clientWidth + 1
      && inRow.clientWidth < parseFloat(getComputedStyle(inRow).fontSize) * 6;
    // A name that wraps is crowded too: the title squeezes before the row overflows.
    return head.scrollWidth > head.clientWidth + 1 || branchTooShort || titleWraps(head);
  });
  cards.forEach(({ head, sub }, i) => {
    if (!crowded[i]) return;
    const moving = ['branch', 'pointer', 'age', 'host'].map((slot) => head.querySelector<HTMLElement>(`[data-slot="${slot}"]`))
      .filter((n): n is HTMLElement => n !== null);
    if (!moving.length) return;
    sub.append(...moving);
    sub.hidden = false;
    head.classList.add('stacked');
  });
  const stillWraps = cards.filter(({ head }, i) => crowded[i] && titleWraps(head));
  for (const { head, sub } of stillWraps) {
    const stats = head.querySelectorAll('.head-stat');
    if (!stats.length) continue;
    // After the branch and pointer, before the age and the host link.
    const after = sub.querySelector('[data-slot="age"], [data-slot="host"]');
    for (const stat of stats) sub.insertBefore(stat, after);
    sub.hidden = false;
    head.classList.add('stacked');
  }
}
