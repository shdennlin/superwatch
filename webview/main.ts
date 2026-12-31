/** Browser entry. Acquires the VS Code API exactly once, applies host messages and
 * renders with safe DOM only. */
import { staleFetchNote } from '../src/age';
import { element, text } from './dom';
import type { DetailsMessageEntry, WorkingMessageEntry } from '../src/protocol';
import { REPO_PAGE_ROWS, groupByOptions, historyFor, pageSources, resolveSelector, type TabView } from '../src/pages/model';
import { githubLine, groupByControl, renderOverview, featureTally, type Arrangement } from './overview';
import { searchBox } from './search';
import { setBranchGroups } from './branch-colors';
import { DEFAULT_FILTERS, WORKING, locate, renderRepository, type HistoryFilters } from './repository';
import { allWallCards, fitCardHeads, renderWall, type WallCard } from './wall';
import { installPopovers } from './popover';
import { refreshAges } from './graph';
import { commitTable } from './virtual';
import { shortcutFor, type ShortcutName } from './shortcuts';
import { closeHelp, helpOpen, moveCard, moveRow, toggleHelp, type RowStep } from './keys';
import { closePickers } from './multiselect';
installPopovers(document);
// Short commit ages ("3h") move on with the clock, without new data or a re-render.
setInterval(() => refreshAges(document, Date.now()), 60_000);
// Card title rows refit when the panel is resized (column count and card width change).
let refit = 0;
window.addEventListener('resize', () => {
  cancelAnimationFrame(refit);
  refit = requestAnimationFrame(() => { fitCardHeads(document); refreshTabHints(document); });
});
import { button } from './dom';
import { restoreDetails, savedDetails } from './details-state';
import { fixedWidth, panelDomId, refreshTabHints, renderTabs, tabDomId } from './tabs';
import { historyId, initialBrowserState, isHostMessage, reduce, setCollapsedAll, toggleCollapsed, type BrowserState } from './state';

declare function acquireVsCodeApi(): { postMessage(message: unknown): void; getState(): unknown; setState(state: unknown): void };

const vscode = acquireVsCodeApi();
let state: BrowserState = initialBrowserState;
/** The tab that should hold focus after the next render (set by tab interactions). */
let pendingFocus: string | null = null;
/** Selected commit per page; kept across data refreshes. */
const selectedCommit = new Map<string, string>();
/** View-only history filters per page (not persisted). */
const filtersByPage = new Map<string, HistoryFilters>();
const filtersFor = (pageId: string) => filtersByPage.get(pageId) ?? DEFAULT_FILTERS;
/** The Overview's search text (view-only, not persisted). */
let overviewQuery = '';
/** The feature (shared branch name) highlighted on the Overview, if any. */
let overviewFeature: string | null = null;
/** The search text of each wall page (view-only, not persisted). */
const wallQueries = new Map<string, string>();
const wallSearch = (pageId: string) => ({ query: wallQueries.get(pageId) ?? '', store: (query: string) => { wallQueries.set(pageId, query); } });
/** How tall each wall card's graph area last was, by checkout ID (bounded, in pixels). */
const MAX_CARD_HEIGHTS = 500;
const saved = vscode.getState() as { version?: number; cardHeights?: Record<string, number> } | undefined;
const cardHeights = new Map<string, number>(Object.entries(saved?.version === 1 && saved.cardHeights && typeof saved.cardHeights === 'object'
  ? saved.cardHeights : {}).filter(([, n]) => Number.isSafeInteger(n) && n > 0 && n <= 5_000).slice(0, MAX_CARD_HEIGHTS));
/** What survives VS Code dropping the hidden webview (a diff opened over it): each
 * page's selected commit and repository-table scroll (bounded). */
const MAX_PAGES_KEPT = 100;
const keptMap = (raw: unknown, valid: (v: unknown) => boolean) => new Map<string, never>(
  (typeof raw === 'object' && raw !== null && !Array.isArray(raw) ? Object.entries(raw as Record<string, unknown>) : [])
    .filter(([k, v]) => k.length <= 600 && valid(v)).slice(-MAX_PAGES_KEPT) as [string, never][]);
const savedPages = saved?.version === 1 ? saved as { selected?: unknown; tableScroll?: unknown } : {};
for (const [pageId, oid] of keptMap(savedPages.selected, (v) => typeof v === 'string' && (v === WORKING || /^[0-9a-f]{40,64}$/.test(v)))) {
  selectedCommit.set(pageId, oid);
}
const tableScroll = keptMap(savedPages.tableScroll, (v) => Number.isSafeInteger(v) && (v as number) >= 0) as Map<string, number>;
/** Scroll positions to put back once that page's table is drawn again. */
const restoreScroll = new Map(tableScroll);
/** Where each page was left when another tab was shown: the page scroll and its Wall
 * cards' own scroll (a repository page's table is in tableScroll). In memory only. */
const leftAt = new Map<string, { y: number; cards: Map<string, number> }>();
/** The checkout just opened from the Overview, until its page has gone to its HEAD commit:
 * its history may arrive later. `missed` once that commit turned out to have no row.
 * Leaving the page drops it, so tabs, refreshes and reloads keep their own scroll. */
let landing: { checkoutId: string; missed: boolean;
  /** A commit chosen on a wall card or a branch, instead of HEAD; `loads` counts the pages
   * asked for while looking for it. */
  oid?: string; loads?: number } | null = null;
/** The row just landed on glows for a moment (`.landed` in styles.css, the same length). */
const LANDED_MS = 2500;
const MAX_LANDING_LOADS = 10;
let landed: { oid: string; at: number } | null = null;
/** Scroll areas inside a page besides its table's rows: the selected commit's two
 * sides, the Uncommitted Changes panel, and the table sideways. Each is kept by page
 * and by what it shows (a panel's data-scroll-key), across redraws (a refresh every
 * few seconds) and tab switches; a panel now showing something else starts at the top. */
const INNER_SCROLLERS: readonly { name: string; selector: string; topToo: boolean }[] = [
  { name: 'meta', selector: '.commit-panel:not(.working-panel) .meta', topToo: true },
  { name: 'files', selector: '.commit-panel:not(.working-panel) .files', topToo: true },
  { name: 'working', selector: '.working-panel', topToo: true },
  // Its rows' position is restored with the rows (tableScroll); here only sideways.
  { name: 'table', selector: '.repository.full .history', topToo: false },
];
const innerAt = new Map<string, Map<string, { top: number; left: number }>>();
function innerSpots(): Map<string, { top: number; left: number }> {
  const spots = new Map<string, { top: number; left: number }>();
  for (const { name, selector } of INNER_SCROLLERS) {
    for (const node of app.querySelectorAll<HTMLElement>(selector)) {
      const key = `${name}\u0000${node.closest<HTMLElement>('[data-scroll-key]')?.dataset.scrollKey ?? ''}`;
      if (node.scrollTop || node.scrollLeft) spots.set(key, { top: node.scrollTop, left: node.scrollLeft });
    }
  }
  return spots;
}
function restoreInner(spots: Map<string, { top: number; left: number }>): void {
  for (const { name, selector, topToo } of INNER_SCROLLERS) {
    for (const node of app.querySelectorAll<HTMLElement>(selector)) {
      const spot = spots.get(`${name}\u0000${node.closest<HTMLElement>('[data-scroll-key]')?.dataset.scrollKey ?? ''}`);
      if (!spot) continue;
      if (topToo) node.scrollTop = spot.top;
      node.scrollLeft = spot.left;
    }
  }
}
/** A page scroll still to reach after a tab switch: the page may be shorter until its
 * cards are drawn. Given up when the user scrolls themselves. */
let pendingY: { page: string; y: number } | null = null;
for (const type of ['wheel', 'keydown', 'pointerdown', 'touchstart'] as const) {
  window.addEventListener(type, () => { pendingY = null; }, { passive: true, capture: true });
}
/** Answers the host sent, by what they are about (review findings A and E): the
 * shared state only holds the latest of each kind, so a page whose answer was replaced
 * by another page's would wait forever. Commit contents never change, so a finished
 * answer is kept (bounded); uncommitted changes are kept per checkout with their
 * generation. The host works on one ask of each kind at a time and drops the older
 * one, so only the last ask is remembered: anything else is asked again when shown. */
const MAX_KEPT_DETAILS = 50;
const MAX_KEPT_WORKING = 20;
const keptDetails = new Map<string, DetailsMessageEntry>();
const keptWorking = new Map<string, WorkingMessageEntry>();
let lastDetailsAsk: string | null = null;
let lastWorkingAsk: string | null = null;
const detailsKey = (repoId: string, checkoutId: string, oid: string) => `${repoId}\u0000${checkoutId}\u0000${oid}`;
function keep<T>(map: Map<string, T>, key: string, value: T, max: number): void {
  map.delete(key);
  map.set(key, value);
  while (map.size > max) map.delete(map.keys().next().value!);
}
/** The details shown for a commit: a kept answer, or the host's latest if it is this one. */
function detailsFor(repoId: string, checkoutId: string, oid: string): DetailsMessageEntry | null {
  const key = detailsKey(repoId, checkoutId, oid);
  const kept = keptDetails.get(key);
  const live = state.details;
  const isLive = live && live.repoId === repoId && live.checkoutId === checkoutId && live.oid === oid;
  // The host's latest answer about this commit is the newest, so a retry this page
  // asked for is never hidden by an older failure; but a read it did not ask for (the
  // host reading the commit again on its own) does not hide details already read.
  if (isLive && (!kept || kept.state !== 'ready' || lastDetailsAsk === key)) return live;
  return kept ?? null;
}
/** A checkout's uncommitted changes: a kept answer, or the host's latest for it. */
function workingFor(repoId: string, checkoutId: string): WorkingMessageEntry | null {
  const live = state.working;
  if (live && live.repoId === repoId && live.checkoutId === checkoutId) return live;
  return keptWorking.get(`${repoId}\u0000${checkoutId}`) ?? null;
}
function askDetails(repoId: string, checkoutId: string, oid: string): void {
  if (!state.snapshot) return;
  lastDetailsAsk = detailsKey(repoId, checkoutId, oid);
  post({ type: 'requestCommitDetails', repoId, checkoutId, oid, generation: state.snapshot.generation });
}
function askWorking(repoId: string, checkoutId: string): void {
  if (!state.snapshot) return;
  const generation = state.snapshot.generation;
  lastWorkingAsk = `${repoId}\u0000${checkoutId}\u0000${generation}`;
  post({ type: 'requestWorkingChanges', repoId, checkoutId, generation });
}
/** Pinned commits per checkout (`repoId NUL checkoutId`), kept across reloads. */
const MAX_PINS = 20;
const pins = new Map<string, string[]>(keptMap((saved as { pinned?: unknown } | undefined)?.pinned,
  (v) => Array.isArray(v) && v.length <= MAX_PINS && v.every((o) => typeof o === 'string' && /^[0-9a-f]{40,64}$/.test(o))));
const pinKey = (repoId: string, checkoutId: string) => `${repoId}\u0000${checkoutId}`;
/** The commit chosen with Select for Compare (the host tells the page); its row is marked. */
let compareBase: { repoId: string; oid: string } | null = null;
function togglePin(repoId: string, checkoutId: string, oid: string): void {
  const key = pinKey(repoId, checkoutId);
  const list = (pins.get(key) ?? []).filter((o) => o !== oid);
  if (list.length === (pins.get(key) ?? []).length) list.push(oid);
  pins.delete(key);
  if (list.length) pins.set(key, list.slice(-MAX_PINS));
  saveState();
}
/** Ask for a checkout's uncommitted changes when its row is open and none were read for
 * this snapshot (asked once per generation). A checkout that is clean now has no row:
 * the selection is dropped instead of asking every generation (finding M). */
function ensureWorking(pageId: string, repoId: string, checkoutId: string): void {
  if (!state.snapshot) return;
  const checkout = state.snapshot.repositories.find((r) => r.id === repoId)?.checkouts.find((c) => c.id === checkoutId);
  const s = checkout?.status;
  if (!checkout || (s?.state === 'exact' && !s.value.staged && !s.value.modified && !s.value.untracked && !s.value.conflicts)) {
    selectedCommit.delete(pageId);
    saveState();
    return;
  }
  const generation = state.snapshot.generation;
  if (workingFor(repoId, checkoutId)?.generation === generation) return;
  if (lastWorkingAsk === `${repoId}\u0000${checkoutId}\u0000${generation}`) return;
  askWorking(repoId, checkoutId);
}
/** The details for a page's selected commit (none for the Uncommitted row). */
function selectedDetails(pageId: string, repoId: string, checkoutId: string): DetailsMessageEntry | null {
  const oid = selectedCommit.get(pageId);
  return oid && oid !== WORKING ? detailsFor(repoId, checkoutId, oid) : null;
}
function saveState(): void {
  const recent = <T>(map: Map<string, T>) => Object.fromEntries([...map].slice(-MAX_PAGES_KEPT));
  vscode.setState({ version: 1, cardHeights: Object.fromEntries(cardHeights), details: savedDetails(),
    selected: recent(selectedCommit), tableScroll: recent(tableScroll), pinned: recent(pins) });
}
/** A page's selection needs its details when none are known for it: after a reload, or
 * when another page's ask replaced this one's. */
function ensureDetails(pageId: string, repoId: string, checkoutId: string): void {
  const oid = selectedCommit.get(pageId);
  if (!oid || !state.snapshot) return;
  if (oid === WORKING) { ensureWorking(pageId, repoId, checkoutId); return; }
  // Known (reading or read) is enough; a failure we did not ask for ourselves, such as
  // one the host replays after a reload, is asked again once.
  const known = detailsFor(repoId, checkoutId, oid);
  if (known && known.state !== 'error') return;
  if (lastDetailsAsk === detailsKey(repoId, checkoutId, oid)) return;
  askDetails(repoId, checkoutId, oid);
}
// The details panel's file view and reviews survive a reload too.
restoreDetails(saved?.version === 1 ? (saved as { details?: unknown }).details : undefined, () => { saveState(); render(); });
/** Record the graph areas just laid out; save only when something changed. */
function measureCards(): void {
  let changed = false;
  for (const area of app.querySelectorAll<HTMLElement>('[data-graph-area]')) {
    const style = getComputedStyle(area);
    const height = Math.round(area.getBoundingClientRect().height + parseFloat(style.marginTop) + parseFloat(style.marginBottom));
    const id = area.dataset.graphArea!;
    if (height <= 0 || cardHeights.get(id) === height) continue;
    cardHeights.delete(id);
    cardHeights.set(id, height);
    if (cardHeights.size > MAX_CARD_HEIGHTS) cardHeights.delete(cardHeights.keys().next().value!);
    changed = true;
  }
  if (changed) saveState();
}

const app = element('main', 'app');
app.addEventListener('rows-painted', () => markLanded());
/** The page shown by the last render. */
let renderedPage: string | null = null;
document.body.append(app);

function post(message: unknown): void {
  vscode.postMessage(message);
}

/** The top bar's parts: the product name (root, revision and resolved commit in its
 * tooltip), when data was last read, and a refresh error banner. With pages they sit
 * in the tab row (name first, time before the page picker) and the banner under it. */
function header(s: BrowserState): { brand: HTMLElement; updated: HTMLElement | null; banner: HTMLElement | null } {
  const summary = s.summary;
  const title = text('h1', 'Superwatch');
  let updated: HTMLElement | null = null;
  if (summary?.root) {
    const resolved = s.snapshot ? ` (${s.snapshot.resolvedRevision.slice(0, 12)})` : '';
    const where = `${summary.root} at ${summary.revision}${resolved}`;
    title.title = where;
    const when = summary.lastSuccess ? new Date(summary.lastSuccess) : null;
    // Just the time; what it means is in the tooltip and the accessible name.
    const time = when ? when.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : null;
    updated = text('span', time ?? 'Not read yet', 'updated muted');
    // The tab row has no name (VS Code's tab says Superwatch): the root lives here.
    updated.title = `${time ? `Updated ${time}` : 'Not read yet'} · ${where}\nLocal data only, never fetched. Last read ${summary.lastSuccess ?? 'not yet'}.`;
    updated.setAttribute('aria-label', time ? `Updated ${time}` : 'Not read yet');
  }
  let banner: HTMLElement | null = null;
  if (summary?.lastError) {
    banner = text('p', `Last refresh failed at ${summary.lastError.at}: ${summary.lastError.message}. Showing the previous data.`, 'error banner');
    banner.setAttribute('role', 'alert');
  }
  return { brand: element('header', 'brand', [title]), updated, banner };
}

/** Collapsed group sections per page (browser only, like collapsed worktrees). */
const collapsedSections = new Map<string, Set<string>>();
/** The page's grouping; one it does not offer (an imported page) shows as the tree. */
function groupByOf(s: BrowserState, pageId: string) {
  const stored = s.pages?.views[pageId]?.groupBy ?? 'tree';
  // Workspace became part of Feature.
  // (Needs attention is gone: a page saved with it shows the tree.)
  const groupBy = stored === 'workspace' ? 'feature' : stored;
  return groupByOptions(pageId).includes(groupBy) ? groupBy : 'tree';
}
function arrangementFor(s: BrowserState, pageId: string): Arrangement {
  const collapsed = collapsedSections.get(pageId) ?? new Set<string>();
  return {
    groupBy: groupByOf(s, pageId),
    ticketPattern: s.summary?.tickets.pattern,
    groups: s.pages?.groups ?? [],
    memberOrder: s.pages?.memberOrder ?? {},
    reorderGroups: (names) => post({ type: 'orderGroups', names }),
    reorderMembers: (section, ids) => post({ type: 'orderMembers', section, ids }),
    collapsed,
    toggle: (key) => {
      const next = new Set(collapsed);
      if (next.has(key)) next.delete(key); else next.add(key);
      collapsedSections.set(pageId, next);
      render();
    },
  };
}
function groupBar(s: BrowserState, pageId: string): HTMLElement {
  return groupByControl(groupByOf(s, pageId),
    (groupBy) => post({ type: 'setGroupBy', pageId, groupBy }),
    () => post({ type: 'requestEditGroups' }), s.pages?.groupProblems ?? [],
    groupByOptions(pageId), s.summary?.tickets.problem ?? null,
    groupByOf(s, pageId) === 'feature' && s.snapshot ? featureTally(s.snapshot, s.github, s.summary?.tickets.pattern) : null);
}

const hiddenColumns = (s: BrowserState) => new Set(s.pages?.hiddenColumns ?? []);

function overview(s: BrowserState): HTMLElement {
  if (!s.snapshot) return loading();
  const line = githubLine(s.github, () => post({ type: 'requestGitHubSignIn' }), () => post({ type: 'openGitHubSetting' }));
  const snapshot = s.snapshot;
  const build = (query: string) => renderOverview(snapshot, s.collapsed, {
    openCommit: (repoId, checkoutId, oid) => openAtCommit(repoId, checkoutId, oid),
    openRepository: (repoId, checkoutId) => {
      landing = checkoutId === null ? null : { checkoutId, missed: false };
      post({ type: 'openRepository', repoId, checkoutId });
    },
    openRepositoryOnHost: (repoId, checkoutId) => post({ type: 'openRepositoryOnHost', repoId, checkoutId }),
    toggleWorktrees: (repoId) => { state = toggleCollapsed(state, repoId); render(); },
    compare: (repoId, checkoutId) => post({ type: 'requestCompare', repoId, checkoutId, pick: false }),
    openPullRequest: (repoId, checkoutId, number) => post({ type: 'openPullRequest', repoId, checkoutId, number }),
    openRun: (repoId, checkoutId, runId) => post({ type: 'openRun', repoId, checkoutId, runId }),
    openRuns: (repoId, checkoutId) => post({ type: 'openRuns', repoId, checkoutId }),
    setColumnWidth: (column, width) => post({ type: 'setColumnWidth', column, width }),
    setColumnOrder: (columns) => post({ type: 'setColumnOrder', columns }),
    selectFeature: (name) => { overviewFeature = name; render(); },
  }, s.github, s.pages ? arrangementFor(s, 'overview') : undefined, hiddenColumns(s), s.pages?.columnWidths ?? {},
  s.pages?.columnOrder, query, overviewFeature);
  const table = build(overviewQuery);
  // Typing highlights rows in place, so the box keeps its focus.
  const search = searchBox(overviewQuery, table, 'tr[data-kind]', (query) => { overviewQuery = query; });
  // The GitHub line shares the Group by row.
  const columnsButton = button('Columns…', 'Choose the columns to show', () => post({ type: 'requestColumns' }), 'opens-list');
  // One switch for every repository with worktrees: off hides them all.
  const withWorktrees = s.snapshot.repositories.filter((r) => r.checkouts.some((c) => c.kind !== 'main')).map((r) => r.id);
  const anyShown = withWorktrees.some((id) => !s.collapsed.has(id));
  const worktreesButton = withWorktrees.length
    ? [button('Worktrees', 'Show worktree rows', () => { state = setCollapsedAll(state, withWorktrees, anyShown); render(); }, 'switch')]
    : [];
  for (const node of worktreesButton) {
    node.setAttribute('role', 'switch');
    node.setAttribute('aria-checked', String(anyShown));
    node.title = anyShown ? 'Hide the worktree rows of every repository' : 'Show the worktree rows of every repository';
  }
  const bar = s.pages
    ? element('div', 'page-bar', [groupBar(s, 'overview'), search, columnsButton, ...worktreesButton, line])
    : element('div', 'page-bar', [search, line]);
  const stale = staleFetchNote(snapshot.repositories, Date.now());
  return element('div', 'overview-page', [bar, ...(stale ? [text('p', stale, 'muted fetch-note')] : []), table]);
}

function repositoryActions(pageId: string, repoId: string, checkoutId: string) {
  return {
    setMode: (mode: 'recent' | 'pointer') => post({ type: 'setGraphMode', pageId, repoId, checkoutId, mode }),
    setDateMode: (dateMode: 'author' | 'commit' | 'age') => post({ type: 'setDateMode', pageId, dateMode }),
    setCount: (count: number) => post({ type: 'setCount', pageId, repoId, checkoutId, count }),
    compareClick: (oid: string) => post({ type: 'compareClick', repoId, checkoutId, oid }),
    loadMore: (generation: number) => post({ type: 'requestLoadMore', pageId, repoId, checkoutId, mode: 'recent', generation }),
    select: (oid: string | null) => {
      if (oid === null) {
        selectedCommit.delete(pageId);
      } else {
        selectedCommit.delete(pageId);
        selectedCommit.set(pageId, oid);
        if (oid === WORKING) {
          // Uncommitted changes are read fresh each time the row is opened.
          askWorking(repoId, checkoutId);
          saveState();
          render();
          return;
        }
        // Commit contents are immutable: a loaded result is reused across refreshes; a
        // failed one is asked again on a new selection.
        if (detailsFor(repoId, checkoutId, oid)?.state !== 'ready') askDetails(repoId, checkoutId, oid);
      }
      saveState();
      render();
    },
    openCheckout: (targetRepo: string, targetCheckout: string) =>
      post({ type: 'openRepository', repoId: targetRepo, checkoutId: targetCheckout }),
    refresh: () => post({ type: 'requestRefresh' }),
    openFileDiff: (oid: string, path: string) => post({ type: 'openFileDiff', repoId, checkoutId, oid, path }),
    openPullRequest: (number: number) => post({ type: 'openPullRequest', repoId, checkoutId, number }),
    openRepositoryOnHost: () => post({ type: 'openRepositoryOnHost', repoId, checkoutId }),
    openChanges: (oid: string) => post({ type: 'openAllChanges', repoId, checkoutId, oid }),
    compare: (pick: boolean) => post({ type: 'requestCompare', repoId, checkoutId, pick }),
    openWorkingDiff: (path: string) => post({ type: 'openWorkingDiff', repoId, checkoutId, path }),
    openWorkingChanges: () => post({ type: 'openWorkingChanges', repoId, checkoutId }),
    setFilters: (filters: HistoryFilters) => {
      const opening = filters.findOpen && !filtersFor(pageId).findOpen;
      filtersByPage.set(pageId, filters);
      render();
      if (opening) document.querySelector<HTMLInputElement>('.find-input')?.focus();
    },
  };
}

function wallActions(pageId: string, firstKey: { repoId: string; checkoutId: string } | null) {
  return {
    knownHeight: (checkoutId: string) => cardHeights.get(checkoutId),
    open: (repoId: string, checkoutId: string | null) => post({ type: 'openRepository', repoId, checkoutId }),
    openCommit: openAtCommit,
    openRepositoryOnHost: (repoId: string, checkoutId: string) => post({ type: 'openRepositoryOnHost', repoId, checkoutId }),
    setMode: (mode: 'recent' | 'pointer') => {
      if (firstKey) post({ type: 'setGraphMode', pageId, ...firstKey, mode });
    },
    setCount: (count: number) => {
      if (firstKey) post({ type: 'setCount', pageId, ...firstKey, count });
    },
    setLayout: (columns: number, height: 'small' | 'medium' | 'large') => post({ type: 'setWallLayout', pageId, columns, height }),
    compare: (repoId: string, checkoutId: string, pick: boolean) => post({ type: 'requestCompare', repoId, checkoutId, pick }),
    loadMore: (repoId: string, checkoutId: string, generation: number) =>
      post({ type: 'requestLoadMore', pageId, repoId, checkoutId, mode: 'recent', generation }),
  };
}

function historyLookup(s: BrowserState, pageId: string) {
  const view = s.pages!.views[pageId];
  return (repoId: string, checkoutId: string, pointerAvailable: boolean) =>
    s.histories.get(historyId(historyFor(repoId, checkoutId, pointerAvailable, view)));
}

function customHeader(tab: TabView, index: number, count: number): HTMLElement {
  const label = tab.label;
  const pin = button(tab.pinned ? 'Unpin' : 'Pin', `${tab.pinned ? 'Unpin' : 'Pin'} page ${label}`,
    () => post({ type: 'pinPage', pageId: tab.id, pinned: !tab.pinned }));
  pin.setAttribute('aria-pressed', String(tab.pinned));
  const controls = element('div', 'page-controls', [
    button('Edit', `Edit page ${label}`, () => post({ type: 'requestEditPage', pageId: tab.id })),
    button('Rename', `Rename page ${label}`, () => post({ type: 'renamePage', pageId: tab.id })),
    button('Move left', `Move page ${label} left`, () => post({ type: 'reorderPage', pageId: tab.id, index: Math.max(2, index - 1) })),
    button('Move right', `Move page ${label} right`, () => post({ type: 'reorderPage', pageId: tab.id, index: Math.min(count - 1, index + 1) })),
    pin,
    button('Delete', `Delete page ${label}`, () => post({ type: 'deleteCustomPage', pageId: tab.id }), 'danger'),
  ]);
  return element('div', 'page-header', [text('h2', label), controls]);
}

function pageContent(s: BrowserState, pageId: string): HTMLElement {
  if (pageId === 'overview') return overview(s);
  const tab = s.pages?.tabs.find((t) => t.id === pageId);
  if (!tab?.available) return text('p', `${tab?.label ?? pageId} is not in the current snapshot.`, 'notice');
  if (!s.snapshot || !s.pages) return loading();
  const snapshot = s.snapshot;
  const view = s.pages.views[pageId];
  if (pageId === 'all-wall') {
    const cards = allWallCards(snapshot);
    const first = cards.find((c): c is Extract<WallCard, { kind: 'repository' }> => c.kind === 'repository' && c.checkout !== null);
    return renderWall(cards, view, { status: true, graph: true, pointer: true }, historyLookup(s, pageId),
      wallActions(pageId, first ? { repoId: first.repo.id, checkoutId: first.checkout!.id } : null),
      { arrangement: arrangementFor(s, pageId), bar: groupBar(s, pageId), snapshot, github: s.github, hidden: hiddenColumns(s), search: wallSearch(pageId) });
  }
  if (tab.kind === 'detail' && tab.repoId && tab.checkoutId) {
    ensureDetails(pageId, tab.repoId, tab.checkoutId);
    const key = historyFor(tab.repoId, tab.checkoutId, tab.pointerMode, view, REPO_PAGE_ROWS);
    return renderRepository(snapshot, tab, view, s.histories.get(historyId(key)), selectedCommit.get(pageId) ?? null,
      repositoryActions(pageId, tab.repoId, tab.checkoutId), undefined, null,
      { filters: filtersFor(pageId), details: selectedDetails(pageId, tab.repoId, tab.checkoutId),
        hidden: hiddenColumns(s), working: workingFor(tab.repoId, tab.checkoutId),
        pinned: pins.get(pinKey(tab.repoId, tab.checkoutId)) ?? [],
        compareBase: compareBase?.repoId === tab.repoId ? compareBase.oid : null,
        landing: landing?.checkoutId === tab.checkoutId ? (landing.missed ? 'missed' : 'seeking') : null });
  }
  const page = s.pages.custom.find((p) => p.id === pageId);
  if (tab.kind === 'custom' && page) {
    const index = s.pages.tabs.findIndex((t) => t.id === pageId);
    const heading = customHeader(tab, index, s.pages.tabs.length);
    // Resolve portable selectors against this snapshot, in hierarchy order.
    const order = new Map(snapshot.repositories.map((r, i) => [r.id, i]));
    // `@group` sources expand to the group's checkouts.
    const resolved = pageSources(snapshot, page.sources, s.pages.groups);
    if (page.layout === 'repository') {
      const found = resolved[0]?.found;
      if (!found) return element('div', '', [heading, text('p', 'This source is not in the current snapshot.', 'notice')]);
      const detail: TabView = { ...tab, repoId: found.repo.id, checkoutId: found.checkout.id, pointerMode: found.repo.pointer !== null };
      ensureDetails(pageId, found.repo.id, found.checkout.id);
      const key = historyFor(found.repo.id, found.checkout.id, detail.pointerMode, view, REPO_PAGE_ROWS);
      return renderRepository(snapshot, detail, view, s.histories.get(historyId(key)), selectedCommit.get(pageId) ?? null,
        repositoryActions(pageId, found.repo.id, found.checkout.id), page.sections, heading,
        { filters: filtersFor(pageId), details: selectedDetails(pageId, found.repo.id, found.checkout.id),
          hidden: hiddenColumns(s), working: workingFor(found.repo.id, found.checkout.id),
          pinned: pins.get(pinKey(found.repo.id, found.checkout.id)) ?? [] });
    }
    const cards: WallCard[] = resolved
      .slice()
      .sort((a, b) => (a.found ? order.get(a.found.repo.id)! : 1e9) - (b.found ? order.get(b.found.repo.id)! : 1e9))
      .map(({ label, found }) => (found ? { kind: 'repository' as const, repo: found.repo, checkout: found.checkout, label }
        : { kind: 'unavailable' as const, label }));
    const first = resolved.find((r) => r.found)?.found;
    return element('div', '', [heading, renderWall(cards, view, page.sections, historyLookup(s, pageId),
      wallActions(pageId, first ? { repoId: first.repo.id, checkoutId: first.checkout.id } : null),
      { arrangement: arrangementFor(s, pageId), bar: groupBar(s, pageId), snapshot, github: s.github, hidden: hiddenColumns(s), search: wallSearch(pageId) })]);
  }
  return text('p', tab.label, 'muted');
}

function body(s: BrowserState): HTMLElement {
  if (s.trusted === false) {
    return text('p', 'This workspace is not trusted. Superwatch reads repositories with native code and starts only after you trust the workspace.', 'notice');
  }
  if (!s.summary) return text('p', 'Starting…', 'muted');
  if (!s.summary.root) {
    return element('div', 'notice', [
      text('p', 'No superproject selected'),
      text('p', 'Run “Superwatch: Select Superproject Root” to choose a workspace folder or directory.', 'muted'),
    ]);
  }
  if (!s.pages) return overview(s);
  const active = s.pages.active;
  const panel = element('section', 'tabpanel', [pageContent(s, active)]);
  const storageAlert = s.pages.storageError
    ? text('p', `${s.pages.storageError} Default pages are shown and the saved data is kept until you run “Superwatch: Reset Views”.`, 'error banner')
    : null;
  storageAlert?.setAttribute('role', 'alert');
  panel.id = panelDomId(active);
  panel.setAttribute('role', 'tabpanel');
  panel.setAttribute('aria-labelledby', tabDomId(active));
  const tabs = renderTabs(s.pages, {
    select: (pageId) => post({ type: 'selectPage', pageId }),
    close: (pageId) => post({ type: 'closePage', pageId }),
    reorder: (pageId, index) => post({ type: 'reorderPage', pageId, index }),
    focus: (pageId) => { pendingFocus = pageId; },
    newPage: () => post({ type: 'requestNewPage' }),
    goToPage: () => post({ type: 'requestCommand', command: 'goToPage' }),
    help: toggleHelp,
  });
  return element('div', 'pages', [storageAlert, tabs, panel]);
}

/** While only an outline is in, what is not read yet must not read as broken: every place
 * that would say a field is missing shows a moving bar instead. */
const NOT_READ = /^(unavailable|status (unavailable|\?)|base \?|branch unknown|◇ unavailable)$/;
function showAsLoading(root: HTMLElement): void {
  for (const node of root.querySelectorAll<HTMLElement>('span, p, td, th')) {
    if (node.childElementCount || !NOT_READ.test(node.textContent ?? '')) continue;
    node.textContent = '';
    node.className = 'skeleton field';
    node.title = '';
    node.removeAttribute('aria-label');
    node.setAttribute('role', 'img');
    node.setAttribute('aria-label', 'loading');
  }
}

/** Before there is anything to show: rows of bars in the table's shape, and words for those
 * who cannot see them. */
function loading(): HTMLElement {
  const rows = Array.from({ length: 8 }, () => element('div', 'skeleton-row',
    [element('span', 'skeleton name'), element('span', 'skeleton branch'), element('span', 'skeleton rest')]));
  const node = element('div', 'skeleton-page', [text('p', 'Reading repositories…', 'muted'), ...rows]);
  node.setAttribute('role', 'status');
  return node;
}

/** Open a repository page on one commit: selected, scrolled to and flashed. */
function openAtCommit(repoId: string, checkoutId: string, oid: string): void {
  selectedCommit.set(`detail:${checkoutId}`, oid);
  landing = { checkoutId, missed: false, oid };
  post({ type: 'openRepository', repoId, checkoutId });
}

/** Go to the HEAD commit of the checkout just opened from the Overview, once its rows are drawn. */
function settleLanding(switched: boolean): void {
  if (!landing || !state.pages) return;
  const { active, tabs, views } = state.pages;
  const tab = tabs.find((t) => t.id === active);
  if (tab?.kind !== 'detail' || !tab.repoId || tab.checkoutId !== landing.checkoutId) {
    // Still on the Overview: the host has not opened the page yet. Any other page: the user went elsewhere.
    if (switched) landing = null;
    return;
  }
  const entry = state.histories.get(historyId(historyFor(tab.repoId, tab.checkoutId, tab.pointerMode, views[active], REPO_PAGE_ROWS)));
  if (!entry?.history) return;
  const goal = landing.oid ?? entry.history.checkoutOid;
  if (landing.missed) {
    // Its row came later (Load more, a filter cleared): the note goes, the user's scroll stays.
    const oid = goal;
    if (oid && commitTable()?.has(oid)) landing = null;
  } else if (locate(goal)) {
    landing = null;
    landed = { oid: goal!, at: performance.now() };
  } else if (entry.state !== 'pending') {
    // A chosen commit older than the rows read: ask for more, a few times.
    if (landing.oid && entry.history.continuation && (landing.loads ?? 0) < MAX_LANDING_LOADS
      && !entry.history.commits.some((c) => c.oid === landing!.oid)) {
      landing.loads = (landing.loads ?? 0) + 1;
      post({ type: 'requestLoadMore', pageId: active, repoId: tab.repoId, checkoutId: tab.checkoutId, mode: 'recent', generation: entry.generation });
    } else landing.missed = true;
  }
}

/** Mark the landed row. A redraw replaces the rows: the glow goes on from where it was. */
function markLanded(): void {
  if (!landed) return;
  const elapsed = performance.now() - landed.at;
  const table = commitTable();
  if (elapsed >= LANDED_MS || !table?.has(landed.oid)) { landed = null; return; }
  // Scrolled out of the drawn rows: it is marked again when drawn (`rows-painted`).
  const row = table.reveal(landed.oid);
  if (!row || row.classList.contains('landed')) return;
  row.style.setProperty('--landed-delay', `${-Math.round(elapsed)}ms`);
  row.classList.add('landed');
}

function render(): void {
  setBranchGroups(state.summary?.branches);
  const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const focusInTabs = active?.getAttribute('role') === 'tab';
  // A pending tab focus (from a tab click/key) must not steal focus the user has
  // since moved into the page content.
  const focusFree = !active || active === document.body || active.closest('[role="tablist"]') !== null;
  if (pendingFocus && !focusFree) pendingFocus = null;
  const focusedPage = pendingFocus ?? (focusInTabs ? active?.dataset.page ?? null : null);
  // A focused commit row keeps focus across re-renders (refreshes, selection).
  const focusedCommit = commitTable(app)?.focused() ?? (active?.classList.contains('commit') ? active.dataset.oid ?? null : null);
  const focusKey = active?.dataset.focusKey ?? null;
  // What a focused search box has selected (the caret included): the re-created one gets it back.
  const selection = active instanceof HTMLInputElement && active.type === 'search'
    ? { start: active.selectionStart ?? active.value.length, end: active.selectionEnd ?? active.value.length } : null;
  const scrollY = window.scrollY;
  // A full-height page scrolls inside its table; keep that position across renders.
  const table = app.querySelector<HTMLElement>('.repository.full .history');
  const previousPage = renderedPage;
  // Wall cards keep their own scroll position across renders too.
  const cardScroll = new Map([...app.querySelectorAll<HTMLElement>('.card[data-checkout] .card-graph > .history')]
    .map((node) => [node.closest<HTMLElement>('.card')!.dataset.checkout!, node.scrollTop] as const));
  const lastTableScroll = table && renderedPage ? { page: renderedPage, top: table.scrollTop, left: table.scrollLeft } : null;
  if (renderedPage) innerAt.set(renderedPage, innerSpots());
  const nextPage = state.pages?.active ?? null;
  const switching = previousPage !== null && nextPage !== previousPage;
  if (switching) {
    // Leaving a page: remember where it was (its table too, without waiting for the
    // scroll listener's delay).
    leftAt.set(previousPage, { y: scrollY, cards: cardScroll });
    if (lastTableScroll) {
      tableScroll.delete(previousPage);
      tableScroll.set(previousPage, Math.round(lastTableScroll.top));
    }
    if (nextPage && tableScroll.has(nextPage)) restoreScroll.set(nextPage, tableScroll.get(nextPage)!);
    pendingY = nextPage ? { page: nextPage, y: leftAt.get(nextPage)?.y ?? 0 } : null;
  }
  const content = body(state);
  const full = content.querySelector('.repository.full') !== null;
  app.classList.toggle('full', full);
  const { brand, updated, banner } = header(state);
  const tabRow = content.querySelector('.tabs');
  if (tabRow) {
    // Every page shares one top row: tabs, time, page buttons; a refresh error under it.
    // No name in it: VS Code's own tab already says Superwatch.
    if (updated) tabRow.querySelector('.go-to-page')?.before(updated);
    if (banner) tabRow.after(banner);
    app.replaceChildren(content);
  } else {
    // Before pages exist (starting, untrusted, no root) the name and time stand alone.
    app.replaceChildren(element('div', 'top-row', [brand, updated, banner]), content);
  }
  if (state.snapshot?.partial) showAsLoading(app);
  fitCardHeads(app);
  measureCards();
  renderedPage = nextPage;
  // The same page stays where it is; a page shown again goes back to where it was left
  // (or the top), once it is tall enough.
  if (pendingY && pendingY.page === renderedPage) {
    window.scrollTo({ top: pendingY.y });
    if (Math.abs(window.scrollY - pendingY.y) < 1) pendingY = null;
  } else window.scrollTo({ top: scrollY });
  const cardsAt = previousPage === renderedPage ? cardScroll : switching && renderedPage ? leftAt.get(renderedPage)?.cards : undefined;
  if (cardsAt) {
    for (const node of app.querySelectorAll<HTMLElement>('.card[data-checkout] .card-graph > .history')) {
      const top = cardsAt.get(node.closest<HTMLElement>('.card')!.dataset.checkout!);
      if (top) node.scrollTop = top;
    }
  }
  const nextTable = app.querySelector<HTMLElement>('.repository.full .history');
  if (nextTable && renderedPage && restoreScroll.has(renderedPage) && nextTable.querySelector('.commit')) {
    // After a reload: back to where this page's table was, once its rows are there.
    nextTable.scrollTop = restoreScroll.get(renderedPage)!;
    restoreScroll.delete(renderedPage);
  } else if (lastTableScroll && lastTableScroll.page === renderedPage && nextTable) {
    nextTable.scrollTop = lastTableScroll.top;
    nextTable.scrollLeft = lastTableScroll.left;
  }
  commitTable(app)?.sync();
  const inner = renderedPage ? innerAt.get(renderedPage) : undefined;
  if (inner) restoreInner(inner);
  if (nextTable && renderedPage) {
    const pageId = renderedPage;
    let timer: ReturnType<typeof setTimeout> | undefined;
    nextTable.addEventListener('scroll', () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        // A table since replaced reads 0; its position was kept when it was.
        if (!nextTable.isConnected) return;
        tableScroll.delete(pageId);
        tableScroll.set(pageId, Math.round(nextTable.scrollTop));
        restoreScroll.delete(pageId);
        saveState();
      }, 250);
    }, { passive: true });
  }
  // Keep the active tab visible in an overflowing tablist, whatever activated it.
  const activeTab = state.pages ? document.getElementById(tabDomId(state.pages.active)) : null;
  const list = activeTab?.closest<HTMLElement>('[role="tablist"]');
  if (activeTab && list) {
    const tabBox = activeTab.getBoundingClientRect();
    const listBox = list.getBoundingClientRect();
    if (tabBox.right > listBox.right) list.scrollLeft += tabBox.right - listBox.right;
    // Behind the fixed tabs is out of sight too; they never need scrolling to.
    else if (!activeTab.closest('.fixed') && tabBox.left < listBox.left + fixedWidth(list)) list.scrollLeft -= listBox.left + fixedWidth(list) - tabBox.left;
  }
  if (focusedCommit) {
    const table = commitTable(app);
    if (table?.has(focusedCommit)) table.hold(focusedCommit);
    else [...document.querySelectorAll<HTMLElement>('button.commit')].find((b) => b.dataset.oid === focusedCommit)?.focus({ preventScroll: true });
  } else if (focusKey) {
    const same = [...document.querySelectorAll<HTMLElement>('[data-focus-key]')].find((n) => n.dataset.focusKey === focusKey);
    same?.focus({ preventScroll: true });
    // A re-created text field keeps the selection, so typing goes on where it was.
    if (same instanceof HTMLInputElement && same.type === 'search' && selection) same.setSelectionRange(selection.start, selection.end);
  }
  if (focusedPage) {
    const target = document.getElementById(tabDomId(focusedPage)) ?? document.getElementById(tabDomId(state.pages?.active ?? ''));
    if (target) {
      target.focus();
      target.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }
  }
  if (state.pages && pendingFocus && state.pages.tabs.some((t) => t.id === pendingFocus)) pendingFocus = null;
  if (switching) landed = null;
  settleLanding(switching);
  markLanded();
}

// Keyboard shortcuts (shortcuts.ts). A key does nothing while typing, and never with
// Ctrl, Cmd or Alt. Each one runs the same control or message as its mouse twin.
const ROW_STEPS: Record<'rowNext' | 'rowPrev' | 'rowFirst' | 'rowLast', RowStep> =
  { rowNext: 'next', rowPrev: 'prev', rowFirst: 'first', rowLast: 'last' };
const COMMIT_COMMANDS = ['copyHash', 'copySubject', 'selectForCompare', 'compareWithSelected', 'diffWithWorkingTree', 'pin'] as const;

/** Click the control whose accessible name is `label`; `false` when the page has none. */
function clickByLabel(label: string): boolean {
  const node = [...document.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.getAttribute('aria-label') === label);
  if (!node) return false;
  node.click();
  return true;
}

/** The commit selected on the shown page, with the checkout it belongs to. */
function selectedTarget(): { repoId: string; checkoutId: string; oid: string } | null {
  const pages = state.pages;
  const tab = pages?.tabs.find((t) => t.id === pages.active);
  const oid = pages ? selectedCommit.get(pages.active) : undefined;
  if (!tab?.repoId || !tab.checkoutId || !oid) return null;
  return { repoId: tab.repoId, checkoutId: tab.checkoutId, oid };
}

/** Run a shortcut; `false` when it does not apply here (then the key is left alone). */
function runShortcut(name: ShortcutName): boolean {
  const pages = state.pages;
  if (!pages && name !== 'help') return false;
  // Repository pages have the toolbar and the commit table; Overview and All Wall do not.
  const onRepo = document.querySelector('.toolbar') !== null;
  const tab = pages?.tabs.find((t) => t.id === pages.active);
  if (name.startsWith('page:')) {
    const target = pages?.tabs[Number(name.slice(5)) - 1];
    if (!target) return false;
    post({ type: 'selectPage', pageId: target.id });
    return true;
  }
  switch (name) {
    case 'help': toggleHelp(); return true;
    case 'refresh': post({ type: 'requestRefresh' }); return true;
    case 'newPage': post({ type: 'requestNewPage' }); return true;
    case 'previousPage': case 'nextPage': post({ type: 'requestCommand', command: name }); return true;
    case 'sourceControl': post({ type: 'requestCommand', command: 'openSourceControl' }); return true;
    case 'editGroups': return clickByLabel('Edit repository groups');
    case 'workingChanges':
      if (!tab?.repoId || !tab.checkoutId) return false;
      post({ type: 'openWorkingChanges', repoId: tab.repoId, checkoutId: tab.checkoutId });
      return true;
    case 'rowNext': case 'rowPrev': case 'rowFirst': case 'rowLast':
      return onRepo && moveRow(ROW_STEPS[name]);
    case 'checkout': return onRepo && clickByLabel('Scroll to the checkout commit');
    case 'pointer': return onRepo && clickByLabel('Scroll to the recorded pointer');
    case 'find': {
      if (!onRepo) return false;
      const open = document.querySelector<HTMLInputElement>('.find-input');
      if (open) { open.focus(); open.select(); return true; }
      clickByLabel('Find commits');
      requestAnimationFrame(() => document.querySelector<HTMLInputElement>('.find-input')?.focus());
      return true;
    }
    case 'branches': {
      // Opens the Branches picker, or moves into its search when it is already open.
      const root = onRepo ? document.querySelector<HTMLElement>('[data-multi="Branches"]') : null;
      const trigger = root?.querySelector<HTMLElement>(':scope > .multi-trigger');
      if (!root || !trigger) return false;
      if (trigger.getAttribute('aria-expanded') === 'true') root.querySelector<HTMLInputElement>('.multi-search')?.focus();
      else trigger.click();
      return true;
    }
    case 'closeTab': {
      // Only the tabs with a × (repository pages) close; the others stay.
      if (!tab?.closable) return false;
      post({ type: 'closePage', pageId: tab.id });
      return true;
    }
    case 'closeAllTabs': {
      const closable = pages?.tabs.filter((t) => t.closable) ?? [];
      if (!closable.length) return false;
      for (const t of closable) post({ type: 'closePage', pageId: t.id });
      return true;
    }
    case 'copyHash': case 'copySubject': case 'selectForCompare': case 'compareWithSelected':
    case 'diffWithWorkingTree': case 'pin': {
      const target = selectedTarget();
      if (!target) return false;
      post({ type: 'runCommitCommand', command: name, ...target });
      return true;
    }
    default: return false;
  }
}

document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') {
    if (closeHelp()) event.preventDefault();
    else closePickers();
    return;
  }
  // The help overlay takes the keys: only ? (and Esc, above) does anything.
  if (helpOpen()) {
    if (event.key === '?') { toggleHelp(); event.preventDefault(); }
    return;
  }
  const target = event.target as HTMLElement | null;
  if (target && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName))) return;
  if (event.ctrlKey || event.metaKey || event.altKey) return;
  // Left and right move between the cards of the All Wall; nothing else on this page does.
  if ((event.key === 'ArrowLeft' || event.key === 'ArrowRight') && !event.shiftKey && moveCard(event.key === 'ArrowRight' ? 1 : -1)) {
    event.preventDefault();
    return;
  }
  const name = shortcutFor(event);
  if (name && runShortcut(name)) event.preventDefault();
});

// Esc clears the highlighted feature on the Overview (a text box takes Esc for itself).
document.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape' || overviewFeature === null) return;
  const target = event.target as HTMLElement | null;
  if (target?.matches('input, textarea, select')) return;
  overviewFeature = null;
  render();
});

// Ctrl/Cmd+F opens find on a page with a commit table.
document.addEventListener('keydown', (event) => {
  if (!(event.key === 'f' && (event.metaKey || event.ctrlKey)) || !state.pages) return;
  const pageId = state.pages.active;
  // A page with a search box (the Overview and the walls) takes Ctrl/Cmd+F for it.
  const search = document.querySelector<HTMLInputElement>('.page-search-input');
  if (search && !document.querySelector('.toolbar')) {
    event.preventDefault();
    search.focus();
    search.select();
    return;
  }
  if (!document.querySelector('.toolbar')) return;
  event.preventDefault();
  filtersByPage.set(pageId, { ...filtersFor(pageId), findOpen: true });
  render();
  const find = document.querySelector<HTMLInputElement>('.find-input');
  find?.focus();
  find?.select();
});

window.addEventListener('message', (event: MessageEvent) => {
  if (!isHostMessage(event.data)) return;
  const message = event.data;
  if (message.type === 'requestMemory') {
    // Chromium's non-standard heap figures; nothing to draw.
    const memory = (performance as unknown as { memory?: { usedJSHeapSize: number; totalJSHeapSize: number } }).memory;
    if (memory) post({ type: 'memoryReport', used: Math.round(memory.usedJSHeapSize), total: Math.round(memory.totalJSHeapSize) });
    return;
  }
  if (message.type === 'compareBase') compareBase = message.repoId && message.oid ? { repoId: message.repoId, oid: message.oid } : null;
  if (message.type === 'pinCommit') togglePin(message.repoId, message.checkoutId, message.oid);
  // Finished answers are kept by what they are about (pending ones live in the state).
  if (message.type === 'commitDetails' && message.entry.state !== 'pending') {
    const e = message.entry;
    const key = detailsKey(e.repoId, e.checkoutId, e.oid);
    // A failure this page did not ask for keeps details already read.
    const keepsRead = e.state === 'error' && lastDetailsAsk !== key && keptDetails.get(key)?.state === 'ready';
    if (!keepsRead) keep(keptDetails, key, e, MAX_KEPT_DETAILS);
  }
  if (message.type === 'workingChanges' && message.entry.state !== 'pending') {
    const e = message.entry;
    keep(keptWorking, `${e.repoId}\u0000${e.checkoutId}`, e, MAX_KEPT_WORKING);
  }
  if (message.type === 'appearance') {
    // CSSOM (allowed by the CSP); rows are measured from the font, so render again.
    // null follows VS Code's UI size; a malformed size keeps the 14px default.
    const size = message.fontSize;
    if (size === null) document.documentElement.style.setProperty('--sw-font-size', 'var(--vscode-font-size)');
    else if (typeof size === 'number' && size >= 10 && size <= 24) document.documentElement.style.setProperty('--sw-font-size', `${size}px`);
    else document.documentElement.style.removeProperty('--sw-font-size');
  }
  state = reduce(state, message);
  render();
});

render();
// The host keeps the pages. This small state (VS Code keeps it across reloads, and it
// lets VS Code restore the panel) remembers how many rows each wall card showed, so
// loading cards hold their height.
saveState();
post({ type: 'ready' });
