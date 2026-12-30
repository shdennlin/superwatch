/** Repository detail page, full height: one toolbar row (repository, branch, author
 * and remote filters, history mode, find, locate and refresh), a one-line summary and
 * the commit table, which fills the rest of the page, scrolls inside itself under a
 * fixed column header and loads more history when scrolled to its end. The summary
 * renders from the snapshot immediately; the table follows when its history (same
 * generation) arrives. Filters are view-only: they never change what is read. */
import type { Checkout, Commit, History, Snapshot } from '../src/backend/contracts';
import { RADIUS_LIMITS, RECENT_LIMITS, type PageView, type Sections, type TabView } from '../src/pages/model';
import type { DetailsMessageEntry, HistoryMessageEntry, WorkingMessageEntry } from '../src/protocol';
import { renderWorkingPanel } from './details';
import { graphWindow } from '../src/graph/window';
import { TOOL_ICONS, button, element, selectOnFocus, text } from './dom';
import { reachable } from './graph';
import { commitTable, renderVirtualGraph } from './virtual';
import { multiSelect } from './multiselect';
import type { DateMode } from '../src/pages/dates';
import { POINTER_LEGEND, STATUS_LEGEND, checkoutCells, compareButtons, treeOrder } from './overview';
import { worktreeBadgesByBranch, type WorktreeBadge } from './worktrees';
import { linkedName } from '../src/pages/groups';
import { checkoutTags } from '../src/pages/workspaces';

export interface HistoryFilters {
  /** Full ref names whose histories are shown together; none means every loaded ref. */
  branches: string[];
  /** Authors whose rows stay highlighted; the others are dimmed. None means no highlight. */
  authors: string[];
  /** Include: show the selected branches' histories. Exclude: hide the commits they reach. */
  branchMode: 'include' | 'exclude';
  /** Show remote-tracking refs and commits only they reach. */
  remotes: boolean;
  find: string;
  findOpen: boolean;
}

export const DEFAULT_FILTERS: HistoryFilters = { branches: [], authors: [], branchMode: 'include', remotes: true, find: '', findOpen: false };

export interface RepositoryActions {
  setMode(mode: 'recent' | 'pointer'): void;
  setCount(count: number): void;
  loadMore(generation: number): void;
  select(oid: string | null): void;
  openCheckout?(repoId: string, checkoutId: string): void;
  refresh?(): void;
  setFilters?(filters: HistoryFilters): void;
  openFileDiff?(oid: string, path: string): void;
  openPullRequest?(number: number): void;
  /** The checkout's hosted repository in the browser (its page knows which). */
  openRepositoryOnHost?(): void;
  /** Compare this checkout's branch with its base, or with a branch to pick. */
  compare?(pick: boolean): void;
  /** Cmd/Ctrl+click on a commit: compare it with the commit selected for compare. */
  compareClick?(oid: string): void;
  openChanges?(oid: string): void;
  /** Uncommitted Changes: one file's diff against HEAD, or all of them. */
  openWorkingDiff?(path: string): void;
  openWorkingChanges?(): void;
  /** The Date column shows another time (author, commit, or age). */
  setDateMode?(mode: DateMode): void;
}

/** The selection value of the Uncommitted Changes row (never an object ID). */
export const WORKING = 'working';

export interface RepositoryExtras {
  filters: HistoryFilters;
  details: DetailsMessageEntry | null;
  /** Columns hidden in the Overview hide in the summary too. */
  hidden?: ReadonlySet<string>;
  /** The last uncommitted-changes read (shown when this checkout's row is selected). */
  working?: WorkingMessageEntry | null;
  /** Commits pinned on this checkout, newest pin last. */
  pinned?: readonly string[];
  /** The commit chosen with Select for Compare, when it belongs to this repository. */
  compareBase?: string | null;
  /** Just opened from the Overview: say why the checkout commit has no row, if it has none.
   * `missed`: already looked for, so keep saying it while more history loads. */
  landing?: 'seeking' | 'missed' | null;
}

/** The row above the first commit while the checkout has uncommitted changes, with its
 * panel under it when selected; right-click offers Open All Changes and Source Control. */
function uncommittedBlock(tab: TabView, checkout: Checkout | undefined, selected: string | null,
  actions: RepositoryActions, extras: RepositoryExtras): HTMLElement | null {
  const s = checkout?.status;
  if (!tab.repoId || !tab.checkoutId || s?.state !== 'exact') return null;
  const { staged, modified, untracked, conflicts } = s.value;
  if (!staged && !modified && !untracked && !conflicts) return null;
  const open = selected === WORKING;
  const counts = [conflicts ? `=${conflicts}` : '', staged ? `+${staged}` : '', modified ? `!${modified}` : '', untracked ? `?${untracked}` : '']
    .filter(Boolean).join(' ');
  const words = [conflicts && `${conflicts} conflicted`, staged && `${staged} staged`, modified && `${modified} modified`, untracked && `${untracked} untracked`]
    .filter(Boolean).join(', ');
  const row = element('button', `working-row${open ? ' selected' : ''}`, [
    element('span', 'cell graph-cell', [element('span', 'working-node')]),
    element('span', 'cell desc', [text('span', 'Uncommitted Changes', 'working-label'), text('span', ` ${counts}`, 'working-counts')]),
    text('span', '', 'cell date'), text('span', '*', 'cell author'), text('code', '*', 'cell hash'),
  ]) as HTMLButtonElement;
  row.type = 'button';
  // Keyboard focus comes back to it after the page is redrawn.
  row.dataset.focusKey = `working-row:${tab.checkoutId}`;
  row.setAttribute('aria-pressed', String(open));
  row.setAttribute('aria-label', `Uncommitted Changes: ${words}`);
  row.title = `Uncommitted Changes: ${words}. Select to list the files`;
  row.dataset.vscodeContext = JSON.stringify({ webviewSection: 'working', repoId: tab.repoId, checkoutId: tab.checkoutId,
    preventDefaultContextMenuItems: true });
  row.addEventListener('click', () => actions.select(open ? null : WORKING));
  const entry = extras.working?.repoId === tab.repoId && extras.working.checkoutId === tab.checkoutId ? extras.working : null;
  const panel = open ? renderWorkingPanel(entry, `working:${tab.checkoutId}`, {
    close: () => actions.select(null),
    openFile: (path) => actions.openWorkingDiff?.(path),
    openAll: () => actions.openWorkingChanges?.(),
  }) : null;
  return element('div', 'working', [row, panel]);
}

/** Pinned commits of this checkout as a strip above the table: each selects its commit
 * (and scrolls to it) when loaded. */
function pinnedStrip(history: History, pinned: readonly string[], selected: string | null, actions: RepositoryActions): HTMLElement | null {
  if (!pinned.length) return null;
  const byOid = new Map(history.commits.map((c) => [c.oid, c]));
  const chips = pinned.map((oid) => {
    const commit = byOid.get(oid);
    const chip = button(`${oid.slice(0, 7)}${commit ? ` ${commit.subject.slice(0, 60)}` : ''}`,
      commit ? `Go to pinned commit ${oid.slice(0, 7)} ${commit.subject}` : `Pinned commit ${oid.slice(0, 7)} is not in the loaded history`,
      () => {
        if (selected !== oid) actions.select(oid);
        commitTable()?.reveal(oid, 'nearest')?.focus({ preventScroll: true });
      }, 'pinned-chip');
    chip.disabled = !commit;
    return chip;
  });
  const strip = element('div', 'pinned-strip', [text('span', 'Pinned', 'muted'), ...chips]);
  strip.setAttribute('role', 'group');
  strip.setAttribute('aria-label', 'Pinned commits');
  return strip;
}

const SUMMARY_COLUMNS = ['Branch', 'Status', 'Upstream', 'Base', 'Pointer', 'Last PR'];

const SUMMARY_KEYS: Record<string, string> = { Branch: 'branch', Status: 'status', Upstream: 'upstream', Base: 'base', Pointer: 'pointer', 'Last PR': 'pr' };

function summaryTable(snapshot: Snapshot, tab: TabView, pointer: boolean, actions: RepositoryActions,
  hidden: ReadonlySet<string> = new Set()): HTMLElement {
  const repo = snapshot.repositories.find((r) => r.id === tab.repoId);
  const checkout = repo?.checkouts.find((c) => c.id === tab.checkoutId);
  const table = element('table', 'overview summary');
  table.setAttribute('aria-label', 'Summary');
  const head = element('tr', '', SUMMARY_COLUMNS.filter((label) => (pointer || label !== 'Pointer') && !hidden.has(SUMMARY_KEYS[label])).map((label) => {
    const th = text('th', label);
    th.setAttribute('scope', 'col');
    if (label === 'Status') th.title = STATUS_LEGEND;
    if (label === 'Pointer') th.title = POINTER_LEGEND;
    return th;
  }));
  // Hiding the pointer section only hides it; pointer state is kept.
  const open = actions.openPullRequest;
  const cells = repo ? checkoutCells(repo, checkout, true, open ? (_checkoutId, n) => open(n) : undefined).filter((td) => (pointer || td.dataset.column !== 'pointer') && td.dataset.column !== 'updated' && !hidden.has(td.dataset.column ?? '')) : [];
  const row = element('tr', '', cells);
  table.append(element('thead', '', [head]), element('tbody', '', [row]));
  return table;
}

/** The summary as one line: branch, status, then labelled counts and facts. */
function summaryLine(snapshot: Snapshot, tab: TabView, pointer: boolean, actions: RepositoryActions,
  hidden: ReadonlySet<string> = new Set()): HTMLElement {
  const repo = snapshot.repositories.find((r) => r.id === tab.repoId);
  const checkout = repo?.checkouts.find((c) => c.id === tab.checkoutId);
  const line = element('div', 'summary-line');
  line.setAttribute('role', 'group');
  line.setAttribute('aria-label', 'Summary');
  if (!repo) return line;
  const labels: Record<string, string> = { upstream: 'Upstream', base: 'Base', pointer: 'Pointer', pr: 'Last PR' };
  // The graph already shows unpushed work on this page: no warning in the upstream cell.
  const open = actions.openPullRequest;
  for (const td of checkoutCells(repo, checkout, false, open ? (_checkoutId, n) => open(n) : undefined,
    actions.compare ? () => actions.compare?.(false) : undefined)) {
    if (td.dataset.column === 'updated') continue;
    const column = td.dataset.column ?? '';
    if ((column === 'pointer' && !pointer) || hidden.has(column)) continue;
    const fact = element('span', `fact fact-${column}`);
    fact.dataset.column = column;
    if (td.title) fact.title = td.title;
    if (labels[column]) fact.append(text('span', `${labels[column]}:`, 'fact-label'), text('span', ' '));
    fact.append(...td.childNodes);
    line.append(fact);
  }
  if (checkout && checkout.branch.state === 'exact' && actions.compare) {
    line.append(...compareButtons(checkout, (pick) => actions.compare?.(pick)));
  }
  return line;
}

let controlSequence = 0;
const ROOT_NOTE = 'Root: recent history only (it has no recorded pointer).';

export function controls(tab: Pick<TabView, 'pointerMode'>, view: PageView,
  actions: Pick<RepositoryActions, 'setMode' | 'setCount'>, rootNote = true, recentCount = true): HTMLElement {
  const name = `mode-${++controlSequence}`;
  const fieldset = element('fieldset', 'history-controls');
  fieldset.append(text('legend', 'History', 'visually-hidden'));
  const segmented = element('span', 'segmented');
  for (const mode of ['recent', 'pointer'] as const) {
    const id = `${name}-${mode}`;
    const input = element('input');
    input.type = 'radio';
    input.name = name;
    input.id = id;
    // The id changes with every redraw; this is how the focus finds the control again.
    input.dataset.focusKey = `history-mode:${mode}`;
    input.checked = (tab.pointerMode ? view.mode : 'recent') === mode;
    input.disabled = mode === 'pointer' && !tab.pointerMode;
    input.addEventListener('change', () => { if (input.checked) actions.setMode(mode); });
    const label = text('label', mode === 'recent' ? 'Recent' : 'Pointer');
    label.setAttribute('for', id);
    if (input.disabled) label.title = ROOT_NOTE;
    segmented.append(element('span', 'seg', [input, label]));
  }
  fieldset.append(segmented);
  if (!tab.pointerMode && rootNote) fieldset.append(text('span', ROOT_NOTE, 'muted note'));
  const pointer = tab.pointerMode && view.mode === 'pointer';
  if (!pointer && !recentCount) return fieldset;
  const countId = `${name}-count`;
  const count = element('input');
  count.type = 'number';
  count.id = countId;
  count.min = String(pointer ? RADIUS_LIMITS.min : RECENT_LIMITS.min);
  count.max = String(pointer ? RADIUS_LIMITS.max : RECENT_LIMITS.max);
  count.value = String(pointer ? view.pointerRadius : view.recentCount);
  const apply = () => {
    const value = Number(count.value);
    if (Number.isSafeInteger(value) && value >= Number(count.min) && value <= Number(count.max)) actions.setCount(value);
  };
  count.addEventListener('change', apply);
  count.addEventListener('keydown', (event) => { if (event.key === 'Enter') apply(); });
  const countLabel = text('label', pointer ? 'Rows above and below the pointer' : 'Rows');
  countLabel.setAttribute('for', countId);
  fieldset.append(element('span', 'count', [countLabel, count]));
  return fieldset;
}

// ---- filters ----------------------------------------------------------------------

const isRemote = (ref: string) => ref.startsWith('refs/remotes/');

/** The loaded history restricted by the branch and remote filters (order kept). */
export function filterHistory(history: History, filters: HistoryFilters): History {
  let keep: Set<string> | null = null;
  if (filters.branches.length) {
    // Each branch's tip and everything behind it: the union of their histories.
    const tips = filters.branches.map((branch) => history.commits.find((c) => c.refs.includes(branch))?.oid ?? null);
    const reached = reachable(history.commits, tips);
    keep = filters.branchMode === 'exclude'
      ? new Set(history.commits.filter((c) => !reached.has(c.oid)).map((c) => c.oid))
      : reached;
  } else if (!filters.remotes) {
    const tips = history.commits.filter((c) => c.refs.some((r) => !isRemote(r))).map((c) => c.oid);
    keep = reachable(history.commits, [...tips, history.checkoutOid, history.pointerOid]);
  }
  if (!keep) return history;
  const visible = keep;
  return { ...history, commits: history.commits.filter((c) => visible.has(c.oid)) };
}

function matches(commit: Commit, needle: string): boolean {
  const n = needle.toLowerCase();
  return commit.subject.toLowerCase().includes(n) || commit.author.toLowerCase().includes(n)
    || commit.oid.startsWith(n) || commit.refs.some((r) => r.toLowerCase().includes(n));
}

function labelled(label: string, control: HTMLElement, id: string): HTMLElement {
  control.id = id;
  const node = text('label', `${label}:`);
  node.setAttribute('for', id);
  control.setAttribute('aria-label', label);
  return element('span', 'tool', [node, control]);
}

/** Include / Exclude: a two-option switch (radio buttons) at the top of the Branches panel. */
function branchModeSwitch(mode: 'include' | 'exclude', onChange: (mode: 'include' | 'exclude') => void): HTMLElement {
  const group = element('div', 'multi-mode');
  group.setAttribute('role', 'radiogroup');
  group.setAttribute('aria-label', 'Branches: include or exclude');
  for (const [value, label] of [['include', 'Include'], ['exclude', 'Exclude']] as const) {
    const option = button(label, label, () => onChange(value), 'multi-mode-option');
    option.setAttribute('role', 'radio');
    option.setAttribute('aria-checked', String(mode === value));
    option.tabIndex = mode === value ? 0 : -1;
    group.append(option);
  }
  return group;
}

function select(options: [string, string][], value: string, onChange: (value: string) => void): HTMLSelectElement {
  const node = element('select', 'dropdown');
  for (const [optionValue, label] of options) {
    const option = element('option');
    option.value = optionValue;
    option.textContent = label;
    option.selected = optionValue === value;
    node.append(option);
  }
  node.addEventListener('change', () => onChange(node.value));
  return node;
}

/** A toolbar icon; `key` is its keyboard shortcut (shown in the tooltip), if it has one. */
function toolIcon(name: string, label: string, onClick: () => void, disabled = false, key?: string): HTMLButtonElement {
  const node = button('', label, onClick, 'icon-button');
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('width', '16');
  svg.setAttribute('height', '16');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  path.setAttribute('d', TOOL_ICONS[name]);
  path.setAttribute('fill', 'currentColor');
  path.setAttribute('fill-rule', 'evenodd');
  svg.append(path);
  node.append(svg);
  node.title = key ? `${label} (${key.toUpperCase()})` : label;
  if (key) node.setAttribute('aria-keyshortcuts', key);
  node.disabled = disabled;
  return node;
}

/** Centre and focus a commit's row; `false` when the table has no such row. */
export function locate(oid: string | null): boolean {
  if (!oid) return false;
  const row = commitTable()?.reveal(oid, 'center');
  row?.focus({ preventScroll: true });
  return !!row;
}

let toolSequence = 0;

function toolbar(snapshot: Snapshot, tab: TabView, view: PageView, history: History | null, actions: RepositoryActions,
  filters: HistoryFilters): HTMLElement {
  const id = `tools-${++toolSequence}`;
  const set = (change: Partial<HistoryFilters>) => actions.setFilters?.({ ...filters, ...change });
  const bar = element('div', 'toolbar');
  bar.setAttribute('role', 'toolbar');
  bar.setAttribute('aria-label', 'History tools');
  // The hosted repository of this checkout, when it has a hosted remote.
  const web = snapshot.repositories.find((r) => r.id === tab.repoId)?.checkouts.find((c) => c.id === tab.checkoutId)?.web ?? null;
  if (web && actions.openRepositoryOnHost) {
    const label = `Open on ${web.host}`;
    const open = button(label, label, () => actions.openRepositoryOnHost?.(), 'link');
    open.title = `Open ${web.owner}/${web.name} on ${web.host} in the browser`;
    bar.append(open);
  }

  const tags = checkoutTags(snapshot);
  const checkouts: [string, string][] = [];
  for (const { repo } of treeOrder(snapshot)) {
    for (const checkout of repo.checkouts) {
      const name = repo.relativePath === '.' ? '. (root)' : repo.relativePath;
      checkouts.push([`${repo.id}\u0000${checkout.id}`, checkout.kind === 'main' ? name : `${name} · ${linkedName({ kind: checkout.kind, label: tags.get(checkout.id)?.tag ?? checkout.label })}`]);
    }
  }
  const repoPicker = select(checkouts, `${tab.repoId}\u0000${tab.checkoutId}`, (value) => {
    const [repoId, checkoutId] = value.split('\u0000');
    actions.openCheckout?.(repoId, checkoutId);
  });
  const commits = history?.commits ?? [];
  const refs = [...new Set(commits.flatMap((c) => c.refs))]
    .filter((r) => r.startsWith('refs/heads/') || (filters.remotes && isRemote(r) && !r.endsWith('/HEAD')))
    .sort((a, b) => Number(isRemote(a)) - Number(isRemote(b)) || a.localeCompare(b));
  const modeSwitch = branchModeSwitch(filters.branchMode, (branchMode) => set({ branchMode }));
  const branches = multiSelect({ label: 'Branches', id: `${id}-branches`, allLabel: 'Show All',
    options: refs.map((r): [string, string] => [r, r.replace(/^refs\/(heads|remotes)\//, '')]),
    selected: filters.branches, onChange: (values) => set({ branches: values }),
    header: modeSwitch, prefix: filters.branchMode === 'exclude' ? 'Exclude: ' : undefined });
  const authors = [...new Set(commits.map((c) => c.author))].sort((a, b) => a.localeCompare(b));
  const authorPicker = multiSelect({ label: 'Authors', id: `${id}-authors`, allLabel: 'All',
    options: authors.map((a): [string, string] => [a, a]), selected: filters.authors,
    onChange: (values) => set({ authors: values }) });
  const remote = element('input');
  remote.type = 'checkbox';
  remote.checked = filters.remotes;
  remote.addEventListener('change', () => set({ remotes: remote.checked, branches: remote.checked ? filters.branches
    : filters.branches.filter((branch) => !isRemote(branch)) }));
  const remoteLabel = text('label', 'Remote');
  remoteLabel.className = 'strong';
  remoteLabel.setAttribute('for', `${id}-remote`);
  remote.id = `${id}-remote`;

  bar.append(
    labelled('Repo', repoPicker, `${id}-repo`),
    branches,
    authorPicker,
    element('span', 'tool check', [remote, remoteLabel]),
    // The page's table scrolls and loads more by itself: no recent row count here.
    controls(tab, view, actions, false, false),
    element('span', 'tool-icons', [
      toolIcon('checkout', 'Scroll to the checkout commit', () => locate(history?.checkoutOid ?? null), !history?.checkoutOid, 'h'),
      toolIcon('pointer', 'Scroll to the recorded pointer', () => locate(history?.pointerOid ?? null), !history?.pointerOid, 'p'),
      toolIcon('find', 'Find commits', () => set({ findOpen: !filters.findOpen })),
      toolIcon('refresh', 'Refresh now', () => actions.refresh?.(), false, 'r'),
    ]),
  );
  return bar;
}

function findBar(filters: HistoryFilters, found: string[], actions: RepositoryActions): HTMLElement {
  const input = element('input', 'find-input');
  input.type = 'search';
  input.value = filters.find;
  input.placeholder = 'Find message, author, hash or ref';
  input.setAttribute('aria-label', 'Find commits');
  input.dataset.focusKey = 'find-input';
  selectOnFocus(input);
  input.addEventListener('input', () => actions.setFilters?.({ ...filters, find: input.value }));
  let index = -1;
  const step = (delta: number) => {
    if (!found.length) return;
    index = (index + delta + found.length) % found.length;
    locate(found[index]);
  };
  input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') { event.preventDefault(); step(event.shiftKey ? -1 : 1); }
    if (event.key === 'Escape') actions.setFilters?.({ ...filters, findOpen: false, find: '' });
  });
  const count = text('span', filters.find ? `${found.length} match${found.length === 1 ? '' : 'es'}` : '', 'muted');
  count.setAttribute('aria-live', 'polite');
  return element('div', 'find-bar', [
    input, count,
    button('↑', 'Previous match', () => step(-1), 'icon-button'),
    button('↓', 'Next match', () => step(1), 'icon-button'),
    button('✕', 'Close find', () => actions.setFilters?.({ ...filters, findOpen: false, find: '' }), 'icon-button'),
  ]);
}

function note(message: string): HTMLElement {
  const node = text('p', message, 'notice boundary-note');
  node.setAttribute('role', 'note');
  return node;
}

const BOUNDARY: Record<string, string> = {
  scanLimit: 'Older history beyond the scan limit is not shown',
  shallow: 'History stops at a shallow boundary in this clone',
  missingObject: 'Some parent commits are missing from this clone',
};

/** Pixels from the end of the table at which scrolling loads more rows. */
const AUTO_LOAD_MARGIN = 240;
/** The history (generation and length) a load-more was last asked for, so a burst of
 * scroll events asks once; a new result or generation allows the next request. */
let requested: string | null = null;

function requestMore(entry: HistoryMessageEntry, actions: RepositoryActions): void {
  const mark = `${entry.generation}:${entry.history?.commits.length ?? 0}:${entry.history?.continuation ?? ''}`;
  if (requested === mark) return;
  requested = mark;
  actions.loadMore(entry.generation);
}

/** Why the checkout commit has no row among `shown`; `null` when it has one (or HEAD has no commit). */
function missingCheckout(loaded: History, filtered: History, shown: readonly Commit[], checkout: Checkout | undefined): string | null {
  const has = (commits: readonly Commit[], oid: string) => commits.some((c) => c.oid === oid);
  const oid = loaded.checkoutOid;
  if (oid === null) {
    return checkout?.head.state === 'exact'
      ? `The checkout commit ${checkout.head.value.slice(0, 7)} is outside the scanned history.` : null;
  }
  if (has(shown, oid)) return null;
  const name = `The checkout commit ${oid.slice(0, 7)}`;
  if (has(filtered.commits, oid)) return `${name} is not among the rows around the recorded pointer. Choose Recent to see it.`;
  if (has(loaded.commits, oid)) return `${name} is hidden by a filter.`;
  return loaded.mode === 'pointer' ? `${name} is not among the rows around the recorded pointer. Choose Recent to see it.`
    : `${name} is not loaded yet. Load more, then press H to go to it.`;
}

function graphArea(tab: TabView, view: PageView, entry: HistoryMessageEntry | undefined, selected: string | null,
  actions: RepositoryActions, extras: RepositoryExtras, headBranch: string | null, hosted: boolean, checkout?: Checkout,
  worktrees: ReadonlyMap<string, WorktreeBadge> = new Map()): HTMLElement {
  const area = element('div', 'graph-area');
  const group = (children: Node[]) => {
    const node = element('div', 'history empty', children);
    node.setAttribute('role', 'group');
    node.setAttribute('aria-label', 'Commit graph');
    return node;
  };
  if (!entry || (entry.state === 'pending' && !entry.history)) {
    area.append(group([text('p', 'Loading history…', 'muted')]));
    return area;
  }
  if (entry.state === 'error' || !entry.history) {
    const alert = text('p', `History unavailable: ${entry.error?.message ?? 'unknown error'}`, 'error');
    alert.setAttribute('role', 'alert');
    area.append(group([alert]));
    return area;
  }
  const filters = extras.filters;
  const history = filterHistory(entry.history, filters);
  const oids = history.commits.map((c) => c.oid);
  const pointerMode = tab.pointerMode && view.mode === 'pointer';
  if (pointerMode && history.pointerOid === null) {
    area.append(note('This history has no recorded pointer to centre on.'));
    return area;
  }
  const window = pointerMode
    ? graphWindow(oids, { mode: 'pointer', pointer: history.pointerOid, radius: view.pointerRadius })
    // Recent mode shows every loaded row: Load more appends beyond the page's row count.
    : graphWindow(oids, { mode: 'recent', count: Math.max(view.recentCount, oids.length) });
  if (window.pointerOutsideScan) {
    area.append(note(`The recorded pointer ${history.pointerOid?.slice(0, 7) ?? ''} is outside the scanned history`
      + `${history === entry.history ? '' : ' or hidden by a filter'}; its summary above is still accurate.`));
    area.append(group([]));
    return area;
  }
  if (history.boundary !== 'complete') {
    const unresolved = history.frontier.length;
    area.append(note(`${BOUNDARY[history.boundary]} (${unresolved} unresolved parent${unresolved === 1 ? '' : 's'}).`));
  }
  const shown = history.commits.slice(window.start, window.end);
  // While a newer read is pending the commit may still arrive with it.
  if (extras.landing === 'missed' || (extras.landing === 'seeking' && entry.state !== 'pending')) {
    const missing = missingCheckout(entry.history, history, shown, checkout);
    if (missing) area.append(note(missing));
  }
  const found = filters.find ? shown.filter((c) => matches(c, filters.find)).map((c) => c.oid) : [];
  if (filters.findOpen) area.append(findBar(filters, found, actions));
  if (window.end === window.start) {
    area.append(group([text('p', 'No commits', 'muted')]));
    return area;
  }
  const dimmed = filters.authors.length ? new Set(shown.filter((c) => !filters.authors.includes(c.author)).map((c) => c.oid)) : undefined;
  const details = selected && extras.details?.oid === selected && extras.details.repoId === tab.repoId
    && extras.details.checkoutId === tab.checkoutId ? extras.details : null;
  const strip = pinnedStrip(entry.history, extras.pinned ?? [], selected, actions);
  if (strip) area.append(strip);
  area.append(renderVirtualGraph(history, {
    start: window.start, end: window.end, pointerOid: history.pointerOid, checkoutOid: history.checkoutOid,
    selected, onSelect: (oid) => actions.select(oid === selected ? null : oid),
    marks: {
      inHead: history.checkoutOid ? reachable(history.commits, [history.checkoutOid]) : null,
      matches: new Set(found), dimmed, headBranch, remotes: filters.remotes, worktrees,
    },
    details, onCloseDetails: () => actions.select(null),
    onOpenFile: (oid, path) => actions.openFileDiff?.(oid, path),
    onOpenPullRequest: hosted ? actions.openPullRequest : undefined,
    onOpenChanges: actions.openChanges,
    // One menu for a commit row and for its branch labels. With a branch, the two branch comparisons are offered for
    // it (the host finds its checkout); without one, Compare… is about the commit.
    menuContext: (oid, branch) => JSON.stringify({ webviewSection: 'commit', repoId: tab.repoId, checkoutId: tab.checkoutId, oid,
      ...(branch === null ? {} : { swBranch: true, branch }), preventDefaultContextMenuItems: true }),
    pinned: new Set(extras.pinned ?? []),
    compareBase: extras.compareBase ?? null,
    onCompareClick: actions.compareClick,
    uncommitted: checkout ? uncommittedBlock(tab, checkout, selected, actions, extras) : null,
    dateMode: view.dateMode, onDateMode: actions.setDateMode,
  }));
  const table = area.lastElementChild as HTMLElement;
  if (!pointerMode && entry.history.continuation) {
    if (entry.state === 'pending') {
      area.append(text('p', 'Loading more history…', 'muted load-more'));
    } else {
      const more = () => requestMore(entry, actions);
      // Scrolling the table to its end loads the next rows; the button stays as a fallback.
      table.addEventListener('scroll', () => {
        if (table.scrollTop > 0 && table.scrollTop + table.clientHeight >= table.scrollHeight - AUTO_LOAD_MARGIN) more();
      }, { passive: true });
      area.append(button('Load more', 'Load more history', more, 'load-more secondary'));
    }
  }
  return area;
}

const ALL_SECTIONS: Sections = { status: true, graph: true, pointer: true };

export function renderRepository(snapshot: Snapshot, tab: TabView, view: PageView,
  entry: HistoryMessageEntry | undefined, selected: string | null, actions: RepositoryActions,
  sections: Sections = ALL_SECTIONS, heading: HTMLElement | null = null,
  extras: RepositoryExtras = { filters: DEFAULT_FILTERS, details: null }): HTMLElement {
  const repo = snapshot.repositories.find((r) => r.id === tab.repoId);
  const checkout = repo?.checkouts.find((c) => c.id === tab.checkoutId);
  const worktrees = worktreeBadgesByBranch(repo?.checkouts ?? []);
  const headBranch = checkout?.branch.state === 'exact' ? checkout.branch.value : null;
  const history = entry?.history ?? null;
  // The tab already names a repository page; custom pages bring their own header. A
  // page with the graph is full height; a status-only page keeps the summary table.
  const summary = !sections.status ? null
    : sections.graph ? summaryLine(snapshot, tab, sections.pointer, actions, extras.hidden)
      : summaryTable(snapshot, tab, sections.pointer, actions, extras.hidden);
  // A linked worktree's summary offers the worktree delete menu (webview/context in package.json);
  // any checkout's summary offers the branch comparisons (the same checkout section as Overview rows).
  if (summary && checkout?.kind === 'worktree') {
    summary.dataset.vscodeContext = JSON.stringify({ webviewSection: 'worktree', repoId: tab.repoId, checkoutId: tab.checkoutId });
  } else if (summary && checkout) {
    summary.dataset.vscodeContext = JSON.stringify({ webviewSection: 'checkout', repoId: tab.repoId, checkoutId: checkout.id });
  }
  return element('div', sections.graph ? 'repository full' : 'repository', [
    heading,
    sections.graph ? toolbar(snapshot, tab, view, history, actions, extras.filters) : null,
    summary,
    sections.graph ? graphArea(tab, view, entry, selected, actions, extras, headBranch, checkout?.web != null, checkout, worktrees) : null,
  ]);
}
