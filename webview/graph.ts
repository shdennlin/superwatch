/** Commit table with a lane graph: one row per commit, a coloured line per lane, ref
 * labels inline and an optional details panel opened under the selected row. The SVG
 * sits behind the rows and uses the same row height, so nodes and text rows align; an
 * opened panel inserts a gap the lanes continue through. Original implementation. */
import type { Commit, History } from '../src/backend/contracts';
import type { DetailsMessageEntry } from '../src/protocol';
import { crop, layout, type GraphEdge, type GraphLayout } from '../src/graph/layout';
import { button, changesIcon, element, text } from './dom';
import { renderCommitPanel } from './details';
import { pullRequestToken } from '../src/pulls';
import { shortAge } from '../src/age';
import type { WorktreeBadge } from './worktrees';
import { navigationKey } from './shortcuts';
import { HASH } from './search';
import { commitTable } from './virtual';
import { commitDateSeconds, nextDateMode, type DateMode } from '../src/pages/dates';

export const ROW = 24;
/** Wall cards' text is this many pixels off the page size (14 → 13 by default). */
export const CARD_FONT_DELTA = -1;

/** One row height for SVG and text rows, measured from the current font so large
 * editor fonts are not clipped; topology is unaffected. */
export function rowHeight(delta = 0): number {
  const size = (parseFloat(getComputedStyle(document.body).fontSize) || 13) + delta;
  return Math.max(ROW, Math.ceil(size * 1.75));
}
export const LANE = 16;
export const PAD = 12;
/** Card graphs (compact, not interactive) draw narrower lanes, so the lane column takes less of a card. */
const COMPACT_LANE = 10;
const COMPACT_PAD = 6;
const spacing = (interactive: boolean) => (interactive ? { lane: LANE, pad: PAD } : { lane: COMPACT_LANE, pad: COMPACT_PAD });
/** Number of distinct lane colours (see `--sw-lane-*` in styles.css). */
export const LANE_COLOURS = 8;
/** Height of the details panel, in rows. */
export const DETAILS_ROWS = 13;
const SVG = 'http://www.w3.org/2000/svg';

export const laneClass = (lane: number) => `lane-${lane % LANE_COLOURS}`;

export interface RowMarks {
  /** Commits reachable from the checkout in the loaded history (others are muted). */
  inHead: ReadonlySet<string> | null;
  /** Rows matching the find text, if any. */
  matches?: ReadonlySet<string>;
  /** Rows whose author is not the selected author (dimmed). */
  dimmed?: ReadonlySet<string>;
  /** The checkout's branch name, highlighted among labels. */
  headBranch?: string | null;
  /** Show remote-tracking labels. */
  remotes?: boolean;
  /** Branches checked out in a linked worktree, by branch name. */
  worktrees?: ReadonlyMap<string, WorktreeBadge>;
}

export interface GraphOptions {
  start: number;
  end: number;
  pointerOid: string | null;
  checkoutOid: string | null;
  selected: string | null;
  onSelect(oid: string): void;
  /** Mini graphs: a row was clicked (they have no selection of their own). */
  onOpen?(oid: string): void;
  /** Mini graphs (wall cards) are not selectable, have no columns and stay out of the tab order. */
  interactive?: boolean;
  marks?: RowMarks;
  /** Details of the selected commit, shown under its row (interactive tables only). */
  details?: DetailsMessageEntry | null;
  onCloseDetails?(): void;
  /** Open the diff of a changed file of the selected commit. */
  onOpenFile?(oid: string, path: string): void;
  /** Open pull request `number` in the browser; absent when the repository has no hosted remote. */
  onOpenPullRequest?(number: number): void;
  /** Open every changed file of a commit in VS Code's multi-file diff. */
  onOpenChanges?(oid: string): void;
  /** `data-vscode-context` for a row: what VS Code passes the right-click menu's commands. `branch` is the local
   * branch the menu is about (a branch label, or a row with exactly one local branch), else null. */
  menuContext?(oid: string, branch: string | null): string;
  /** The commit chosen with Select for Compare (marked on its row). */
  compareBase?: string | null;
  /** Cmd/Ctrl+click on a row: compare it with the selected commit (the host decides). */
  onCompareClick?(oid: string): void;
  /** Commits pinned on this checkout (a pin mark on their rows). */
  pinned?: ReadonlySet<string>;
  /** The Uncommitted Changes row (and its open panel), drawn above the first commit. */
  uncommitted?: HTMLElement | null;
  /** The layout of the whole history, when the caller already has it (it repaints often). */
  layout?: GraphLayout;
  /** How many rows the table holds, when only some of them are drawn. */
  total?: number;
  /** Arrow keys on a row: the caller moves the focus (the neighbour may not be drawn). */
  onStep?(oid: string, delta: 1 | -1): void;
  /** Which time the Date column shows; a click on its header asks for the next one. */
  dateMode?: DateMode;
  onDateMode?(mode: DateMode): void;
}

const DATE_HEAD_NAME: Record<DateMode, string> = {
  author: 'author dates', commit: 'commit dates', age: 'ages since commit',
};

/** The Date column's header: a button that cycles the mode when the table can change it. */
function dateHeader(mode: DateMode, next: ((mode: DateMode) => void) | undefined): HTMLElement {
  const label = `Date · ${mode}`;
  if (!next) return text('span', label, 'cell date-head');
  const nextMode = nextDateMode(mode);
  return button(label, `Date column: showing ${DATE_HEAD_NAME[mode]}. Activate to show ${DATE_HEAD_NAME[nextMode]}.`,
    () => next(nextMode), 'cell date-head');
}

/** A mark for the commit chosen with Select for Compare. */
function compareIcon(): HTMLElement {
  const node = text('span', '\u21c4', 'marker compare-mark');
  node.title = 'Selected for compare (Cmd/Ctrl+click another commit to compare with it)';
  node.setAttribute('role', 'img');
  node.setAttribute('aria-label', 'selected for compare');
  return node;
}

export const PIN_PATH = 'M6 1.5h4l-.5 4 2.5 2.5H4L6.5 5.5 6 1.5ZM8 8v6.5';

/** A small pin mark for a pinned commit. */
function pinIcon(): HTMLElement {
  const node = element('span', 'marker pin');
  node.title = 'Pinned (right-click to unpin)';
  node.setAttribute('role', 'img');
  node.setAttribute('aria-label', 'pinned');
  const glyph = svg('svg', { viewBox: '0 0 16 16', width: 12, height: 12, 'aria-hidden': 'true' });
  glyph.append(svg('path', { d: PIN_PATH, fill: 'none', stroke: 'currentColor', 'stroke-width': 1.3, 'stroke-linejoin': 'round' }));
  node.append(glyph as unknown as Node);
  return node;
}

/** A row's "Open changes" icon (a pointer target: the row itself is a button; the details
 * toolbar has the keyboard equivalent). */
function openChangesIcon(oid: string, subject: string, open: (oid: string) => void): HTMLElement {
  const node = element('span', 'open-changes');
  node.title = `Open changes of ${oid.slice(0, 7)} ${subject.slice(0, 40)}`;
  node.setAttribute('aria-hidden', 'true');
  node.append(changesIcon());
  node.addEventListener('click', (event) => {
    event.stopPropagation();
    event.preventDefault();
    open(oid);
  });
  return node;
}

/** A subject with its `#N` as a link when it names a merged pull request. The row is a
 * button, so the link is a pointer target only; the details panel has a real button. */
function subjectNode(subject: string, open: ((number: number) => void) | undefined): HTMLElement {
  const node = element('span', 'subject');
  node.title = subject;
  const token = open ? pullRequestToken(subject) : null;
  if (!token || !open) {
    node.textContent = subject;
    return node;
  }
  const link = text('span', subject.slice(token.start, token.end), 'pr-link');
  link.title = `Open pull request #${token.number} in the browser`;
  link.addEventListener('click', (event) => {
    event.stopPropagation();
    event.preventDefault();
    open(token.number);
  });
  node.append(document.createTextNode(subject.slice(0, token.start)), link, document.createTextNode(subject.slice(token.end)));
  return node;
}

function svg<K extends keyof SVGElementTagNameMap>(tag: K, attributes: Record<string, string | number>): SVGElementTagNameMap[K] {
  const node = document.createElementNS(SVG, tag);
  for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, String(value));
  return node;
}

export function shortRef(ref: string): string {
  if (ref.startsWith('refs/heads/')) return ref.slice('refs/heads/'.length);
  if (ref.startsWith('refs/remotes/')) return ref.slice('refs/remotes/'.length);
  if (ref.startsWith('refs/tags/')) return `tag ${ref.slice('refs/tags/'.length)}`;
  return ref;
}

export type RefLabel =
  | { kind: 'branch'; name: string; remotes: string[]; current: boolean }
  | { kind: 'remote'; name: string }
  | { kind: 'tag'; name: string };

/** Group a commit's refs into labels: a local branch absorbs remote-tracking refs of
 * the same name (`develop | origin`), other remote refs stand alone, tags last. */
export function refLabels(refs: readonly string[], headBranch: string | null = null, remotes = true): RefLabel[] {
  const branches = refs.filter((r) => r.startsWith('refs/heads/')).map((r) => r.slice(11));
  const remoteRefs = refs.filter((r) => r.startsWith('refs/remotes/')).map((r) => r.slice(13))
    .filter((r) => !r.endsWith('/HEAD'));
  const used = new Set<string>();
  const labels: RefLabel[] = branches.map((name) => {
    const tracking = remoteRefs.filter((r) => r.slice(r.indexOf('/') + 1) === name);
    tracking.forEach((r) => used.add(r));
    return { kind: 'branch', name, remotes: remotes ? tracking.map((r) => r.slice(0, r.indexOf('/'))) : [],
      current: name === headBranch };
  });
  if (remotes) for (const r of remoteRefs) if (!used.has(r)) labels.push({ kind: 'remote', name: r });
  for (const r of refs) if (r.startsWith('refs/tags/')) labels.push({ kind: 'tag', name: r.slice(10) });
  // The checkout's branch first, like the commit it names.
  return labels.sort((a, b) => Number(b.kind === 'branch' && b.current) - Number(a.kind === 'branch' && a.current));
}

const ICONS: Record<string, string> = {
  branch: 'M5 3.5a1.5 1.5 0 1 1-2 1.415V11.1a1.5 1.5 0 1 1-1 0V4.915A1.5 1.5 0 0 1 5 3.5Zm6 2a1.5 1.5 0 0 1-1 1.415V7.5a2.5 2.5 0 0 1-2.5 2.5H5.6a1.5 1.5 0 1 1 0-1h1.9A1.5 1.5 0 0 0 9 7.5v-.585A1.5 1.5 0 1 1 11 5.5Z',
  tag: 'M2 2h5.6l6.4 6.4-5.6 5.6L2 7.6V2Zm2.8 3.8a1 1 0 1 0 0-2 1 1 0 0 0 0 2Z',
  cloud: 'M4.5 13A3.5 3.5 0 0 1 4 6.04 4.5 4.5 0 0 1 12.7 6.5 3.25 3.25 0 0 1 12.25 13H4.5Z',
};

export function icon(name: keyof typeof ICONS | string, className = 'icon'): SVGSVGElement {
  const root = svg('svg', { viewBox: '0 0 16 16', width: 12, height: 12, class: className, 'aria-hidden': 'true', focusable: 'false' });
  root.append(svg('path', { d: ICONS[name] ?? '', fill: 'currentColor' }));
  return root;
}

/** A popover shown at once on hover or keyboard focus (the owner adds `has-popover`). */
export function worktreePopover(entries: readonly { name: string; branch: string | null; path: string | null }[]): HTMLElement {
  const lines = entries.flatMap((entry) => [
    element('span', 'popover-line', [text('strong', entry.name),
      text('span', entry.branch ? ` on ${entry.branch}` : ' (detached HEAD)')]),
    ...(entry.path ? [text('span', entry.path, 'popover-path')] : []),
  ]);
  const pop = element('span', 'popover', lines);
  pop.setAttribute('role', 'tooltip');
  return pop;
}

/** The mark of a checkout that lives in a linked worktree: the hollow node the graph already
 * uses for a checkout, so it reads as "checked out here too". Coloured by its lane. */
export function worktreeMark(): SVGSVGElement {
  const root = svg('svg', { viewBox: '0 0 10 10', width: 10, height: 10, class: 'wt-mark', 'aria-hidden': 'true', focusable: 'false' });
  root.append(svg('circle', { cx: 5, cy: 5, r: 3.5 }));
  return root;
}

/** A branch checked out in a linked worktree: a hollow node; its popover gives the name,
 * the branch and the checkout path. */
export function worktreeChip(badge: WorktreeBadge): HTMLElement {
  const chip = element('span', 'ref-worktree has-popover', [
    worktreeMark() as unknown as Node,
    text('span', 'worktree', 'wt-word'),
    worktreePopover([{ name: badge.name, branch: badge.branch, path: badge.path }]),
  ]);
  chip.tabIndex = 0;
  chip.setAttribute('aria-label', `Checked out in linked worktree ${badge.name}`);
  return chip;
}

/** The recorded pointer as a small diamond (its node's shape), named on hover. */
function pointerIcon(): HTMLElement {
  const node = element('span', 'marker pointer');
  node.title = 'Recorded pointer: the commit the superproject records';
  node.setAttribute('role', 'img');
  node.setAttribute('aria-label', 'recorded pointer');
  const icon = svg('svg', { viewBox: '0 0 10 10', width: 10, height: 10, 'aria-hidden': 'true' });
  icon.append(svg('polygon', { points: '5,0.5 9.5,5 5,9.5 0.5,5' }));
  node.append(icon as unknown as Node);
  return node;
}

export function renderRefLabel(label: RefLabel, lane: number, worktree?: WorktreeBadge): HTMLElement {
  const node = element('span', `ref ${label.kind} ${laneClass(lane)}${label.kind === 'branch' && label.current ? ' current' : ''}`);
  node.append(element('span', 'ref-icon', [icon(label.kind === 'tag' ? 'tag' : label.kind === 'remote' ? 'cloud' : 'branch') as unknown as Node]));
  node.append(text('span', label.name, 'ref-name'));
  if (label.kind === 'branch') for (const remote of label.remotes) node.append(text('span', remote, 'ref-remote'));
  if (worktree) node.append(worktreeChip(worktree));
  node.title = label.kind === 'tag' ? `tag ${label.name}`
    : label.kind === 'remote' ? `remote-tracking ${label.name}`
      : `branch ${label.name}${label.remotes.length ? ` (also ${label.remotes.map((r) => `${r}/${label.name}`).join(', ')})` : ''}`;
  return node;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
/** `17 Nov 2026 21:31` in the viewer's local time. */
export function formatDate(seconds: number): string {
  const d = new Date(seconds * 1000);
  if (Number.isNaN(d.getTime())) return '';
  const two = (n: number) => String(n).padStart(2, '0');
  return `${d.getDate()} ${MONTHS[d.getMonth()]} ${d.getFullYear()} ${two(d.getHours())}:${two(d.getMinutes())}`;
}

/** The full commit and author times, for a tooltip (`Committed …` / `Authored …`). */
export function timesTitle(commit: Pick<Commit, 'time' | 'authorTime'>, lead = 'Committed'): string {
  return `${lead} ${formatDate(commit.time)}\nAuthored ${formatDate(commit.authorTime)}`;
}

/** A short relative commit time that `refreshAges` keeps current. */
export function ageNode(commit: Pick<Commit, 'time' | 'authorTime'>, className: string, lead?: string): HTMLElement {
  const node = text('span', shortAge(commit.time, Date.now()), className);
  node.dataset.commitTime = String(commit.time);
  node.title = timesTitle(commit, lead);
  return node;
}

/** Bring every short commit age under `root` up to `nowMs`. */
export function refreshAges(root: ParentNode, nowMs: number): void {
  for (const node of root.querySelectorAll<HTMLElement>('[data-commit-time]')) {
    const age = shortAge(Number(node.dataset.commitTime), nowMs);
    if (node.textContent !== age) node.textContent = age;
  }
}

/** What a search box matches a commit by: its subject, hash and author. */
export const commitKey = (commit: Commit): string => [commit.subject, commit.author, `${HASH}${commit.oid}`].join('\n');

/** One row's Date cell: the chosen time in full, with both times in the tooltip. */
function dateCell(commit: Commit, mode: DateMode): HTMLElement {
  if (mode === 'age') return ageNode(commit, 'cell date');
  const node = text('span', formatDate(commitDateSeconds(commit, mode)), 'cell date');
  node.title = timesTitle(commit);
  return node;
}

/** Commits reachable from `tips` inside the loaded history. */
export function reachable(commits: readonly Commit[], tips: readonly (string | null)[]): Set<string> {
  const byOid = new Map(commits.map((c) => [c.oid, c]));
  const seen = new Set<string>();
  const stack = tips.filter((t): t is string => t !== null && byOid.has(t));
  while (stack.length) {
    const oid = stack.pop()!;
    if (seen.has(oid)) continue;
    seen.add(oid);
    for (const parent of byOid.get(oid)?.parents ?? []) if (byOid.has(parent) && !seen.has(parent)) stack.push(parent);
  }
  return seen;
}

let clipSequence = 0;

/** Path of one edge. A first-parent edge that changes lane runs down its child's lane
 * and joins the parent's lane in the parent's row; other lane changes (merges, new
 * lanes) leave the child's row and then run down the parent's lane. */
function edgePath(edge: GraphEdge, firstParent: boolean, x: (lane: number) => number, y1: number, y2: number, row: number): {
  d: string; lane: number;
} {
  const x1 = x(edge.fromLane);
  const xr = x(edge.runLane);
  const x2 = x(edge.toLane);
  if (x1 === x2 && xr === x2) return { d: `M ${x1} ${y1} V ${y2}`, lane: edge.fromLane };
  if (firstParent && !edge.boundary) {
    const turn = Math.max(y1, y2 - row);
    return { d: `M ${x1} ${y1} V ${turn} C ${x1} ${turn + row * 0.55}, ${x2} ${y2 - row * 0.45}, ${x2} ${y2}`, lane: edge.fromLane };
  }
  if (edge.boundary) {
    return { d: `M ${x1} ${y1} C ${x1} ${y1 + row * 0.55}, ${x2} ${y1 + row * 0.45}, ${x2} ${y1 + row} V ${y2}`, lane: edge.toLane };
  }
  // A later parent: out of the child's lane one row down, along the lane reserved for it,
  // and into the parent's own lane near the parent's row. It never runs in another line's lane.
  const turn = Math.max(y1 + row, y2 - row);
  return {
    d: `M ${x1} ${y1} C ${x1} ${y1 + row * 0.55}, ${xr} ${y1 + row * 0.45}, ${xr} ${y1 + row} V ${turn} `
      + `C ${xr} ${turn + row * 0.55}, ${x2} ${y2 - row * 0.45}, ${x2} ${y2}`,
    lane: edge.runLane,
  };
}

/** For each drawn row, the highest lane it shows: its node, and every edge passing
 * through it. A card only needs the lanes of the rows in view, not of the whole loaded
 * history (whose deepest merges set the full width). */
/** Lane extents of the rows a non-interactive graph paints, from row `first` on. */
const rowLanes = new WeakMap<HTMLElement, { first: number; lanes: number[] }>();

function laneExtents(view: { start: number; end: number; nodes: { row: number; lane: number }[]; edges: GraphEdge[] }): number[] {
  const lanes = new Array<number>(view.end - view.start).fill(0);
  for (const node of view.nodes) lanes[node.row - view.start] = Math.max(lanes[node.row - view.start], node.lane);
  for (const edge of view.edges) {
    const top = Math.max(edge.fromRow, view.start);
    const bottom = Math.min(edge.boundary ? view.end - 1 : edge.toRow, view.end - 1);
    const lane = Math.max(edge.fromLane, edge.toLane, edge.runLane);
    for (let r = top; r <= bottom; r++) lanes[r - view.start] = Math.max(lanes[r - view.start], lane);
  }
  return lanes;
}

/** The lane column width for lanes 0…`maxLane` (as renderGraph sizes it). */
export function laneColumnWidth(maxLane: number, interactive: boolean): number {
  const { lane, pad } = spacing(interactive);
  return Math.max(pad * 2 + Math.max(0, maxLane) * lane, interactive ? 56 : 24);
}

/** Narrow a drawn (compact) graph's lane column to the rows now in its scroll view; the
 * text column moves with it. Lane positions never change, so nothing is redrawn. */
export function fitLaneColumn(container: HTMLElement): void {
  const extent = rowLanes.get(container);
  if (!extent?.lanes.length) return;
  const row = parseFloat(getComputedStyle(container).getPropertyValue('--row')) || rowHeight();
  // Rows are absolute (scroll position); the extents start at the painted window's first row.
  const first = Math.max(extent.first, Math.floor(container.scrollTop / row));
  const last = Math.min(extent.first + extent.lanes.length - 1, Math.ceil((container.scrollTop + container.clientHeight) / row));
  let max = 0;
  for (let r = first; r <= last; r++) max = Math.max(max, extent.lanes[r - extent.first]);
  container.style.setProperty('--graph-w', `${laneColumnWidth(max, false)}px`);
}

export function renderGraph(history: History, options: GraphOptions): HTMLElement {
  const interactive = options.interactive ?? true;
  const full = options.layout ?? layout(history.commits);
  const view = crop(full, options.start, options.end);
  const rows = view.end - view.start;
  // Wall cards use text one pixel smaller than the page (see .card in styles.css).
  const row = interactive ? rowHeight() : rowHeight(CARD_FONT_DELTA);
  const { lane, pad } = spacing(interactive);
  const width = pad * 2 + Math.max(0, view.width - 1) * lane;
  const selectedRow = interactive && options.selected !== null
    ? view.nodes.find((n) => n.oid === options.selected)?.row ?? null : null;
  const gap = selectedRow !== null && options.details !== undefined ? DETAILS_ROWS * row : 0;
  const height = Math.max(rows, 1) * row + gap;
  const x = (column: number) => pad + column * lane;
  const y = (r: number) => (r - view.start) * row + row / 2 + (selectedRow !== null && r > selectedRow ? gap : 0);
  const marks = options.marks ?? { inHead: null };
  const byOid = new Map(history.commits.map((c) => [c.oid, c]));

  const root = svg('svg', { width, height, viewBox: `0 0 ${width} ${height}`, role: 'img', class: 'lanes',
    'aria-label': `${options.total ?? rows} commits in ${view.width} lanes` });
  const clipId = `graph-clip-${++clipSequence}`;
  const defs = svg('defs', {});
  const clip = svg('clipPath', { id: clipId });
  clip.append(svg('rect', { x: 0, y: 0, width, height }));
  defs.append(clip);
  const edges = svg('g', { 'clip-path': `url(#${clipId})`, class: 'edges' });
  for (const edge of view.edges) {
    const first = byOid.get(edge.child)?.parents[0] === edge.parent;
    const y2 = edge.boundary ? height + row : y(edge.toRow);
    const { d, lane } = edgePath(edge, first, x, y(edge.fromRow), y2, row);
    const muted = marks.inHead && !marks.inHead.has(edge.child) ? ' off-head' : '';
    edges.append(svg('path', { d, class: `edge ${laneClass(lane)}${edge.boundary ? ' boundary' : ''}${muted}`,
      'data-edge': '', 'data-child': edge.child, 'data-parent': edge.parent }));
  }
  const nodes = svg('g', { class: 'nodes' });
  for (const node of view.nodes) {
    const cx = x(node.lane);
    const cy = y(node.row);
    const commit = byOid.get(node.oid)!;
    const markers = [node.oid === options.pointerOid ? 'pointer' : '', node.oid === options.checkoutOid ? 'checkout' : '']
      .filter(Boolean).join(' ');
    const group = svg('g', { 'data-node': node.oid, class: `node ${laneClass(node.lane)}${node.oid === options.selected ? ' selected' : ''}` });
    if (markers) group.setAttribute('data-marker', markers);
    if (markers.includes('pointer')) {
      group.append(svg('polygon', { points: `${cx},${cy - 7} ${cx + 7},${cy} ${cx},${cy + 7} ${cx - 7},${cy}`, class: 'pointer' }));
    }
    if (markers.includes('checkout')) group.append(svg('circle', { cx, cy, r: 4.5, class: 'checkout' }));
    else if (!markers) group.append(svg('circle', { cx, cy, r: 4 }));
    const title = svg('title', {});
    const inHead = marks.inHead ? (marks.inHead.has(node.oid) ? 'Included in the checkout' : 'Not in the checkout') : '';
    title.textContent = [`${node.oid.slice(0, 8)} ${commit.subject}`, inHead,
      commit.refs.length ? `Refs: ${commit.refs.map(shortRef).join(', ')}` : ''].filter(Boolean).join('\n');
    group.append(title);
    nodes.append(group);
  }
  root.append(defs, edges, nodes);

  const list = element('ol', 'commit-rows');
  for (const node of view.nodes) {
    const commit = byOid.get(node.oid)!;
    const selected = node.oid === options.selected;
    const merge = commit.parents.length > 1;
    const classes = ['commit',
      interactive ? '' : 'static',
      selected ? 'selected' : '',
      options.compareBase === node.oid ? 'compare-base' : '',
      node.oid === options.checkoutOid ? 'head' : '',
      merge || (marks.inHead !== null && !marks.inHead.has(node.oid)) ? 'muted-row' : '',
      marks.matches?.has(node.oid) ? 'match' : '',
      marks.dimmed?.has(node.oid) ? 'dimmed' : '',
    ].filter(Boolean).join(' ');
    const rowNode = interactive ? element('button', classes) : element('div', classes);
    rowNode.dataset.oid = commit.oid;
    // A search (on a wall card's graph) matches the subject of the row.
    rowNode.dataset.search = commitKey(commit);
    const labels = refLabels(commit.refs, marks.headBranch ?? null, marks.remotes ?? true);
    const localBranches = labels.flatMap((l) => (l.kind === 'branch' ? [l.name] : []));
    if (interactive && options.menuContext) rowNode.dataset.vscodeContext = options.menuContext(commit.oid, localBranches.length === 1 ? localBranches[0]! : null);
    if (rowNode instanceof HTMLButtonElement) {
      rowNode.type = 'button';
      rowNode.setAttribute('aria-pressed', String(selected));
      // The marks are shapes on screen, words for assistive technology.
      const said = [commit.oid === options.checkoutOid ? 'checked out' : '', commit.oid === options.pointerOid ? 'recorded pointer' : '',
        options.pinned?.has(commit.oid) ? 'pinned' : '', options.compareBase === commit.oid ? 'selected for compare' : '']
        .filter(Boolean);
      rowNode.setAttribute('aria-label', `${commit.oid.slice(0, 7)} ${commit.subject}${said.length ? ` (${said.join(', ')})` : ''}`);
      rowNode.addEventListener('click', (event) => {
        // Cmd (macOS) or Ctrl: the compare gesture, not a selection of the row.
        if ((event.metaKey || event.ctrlKey) && options.onCompareClick) {
          event.preventDefault();
          options.onCompareClick(commit.oid);
          return;
        }
        options.onSelect(commit.oid);
      });
      rowNode.addEventListener('keydown', (event) => {
        const key = navigationKey(event);
        if (key !== 'ArrowDown' && key !== 'ArrowUp') return;
        if (options.onStep) {
          event.preventDefault();
          options.onStep(commit.oid, key === 'ArrowDown' ? 1 : -1);
          return;
        }
        const all = [...list.querySelectorAll<HTMLButtonElement>('button.commit')];
        const next = all[all.indexOf(rowNode) + (key === 'ArrowDown' ? 1 : -1)];
        if (next) {
          event.preventDefault();
          next.focus();
        }
      });
    }
    const description = element('span', 'cell desc');
    // The checkout is the hollow node and the bold current-branch label; only a detached
    // HEAD (no branch label to stress) gets a small HEAD tag, as git log shows it.
    const onBranch = marks.headBranch ? commit.refs.includes(`refs/heads/${marks.headBranch}`) : false;
    if (commit.oid === options.checkoutOid && !onBranch) {
      const head = text('span', 'HEAD', 'marker head');
      head.title = marks.headBranch ? `HEAD (on ${marks.headBranch}, not labelled here)` : 'HEAD (detached)';
      description.append(head);
    }
    if (commit.oid === options.pointerOid) description.append(pointerIcon());
    if (options.compareBase === commit.oid) description.append(compareIcon());
    if (options.pinned?.has(commit.oid)) description.append(pinIcon());
    for (const label of labels) {
      const worktree = label.kind === 'branch' ? marks.worktrees?.get(label.name) : undefined;
      const labelNode = renderRefLabel(label, node.lane, worktree);
      if (interactive && label.kind === 'branch' && options.menuContext) labelNode.dataset.vscodeContext = options.menuContext(commit.oid, label.name);
      description.append(labelNode);
    }
    description.append(subjectNode(commit.subject, interactive ? options.onOpenPullRequest : undefined));
    if (interactive && options.onOpenChanges && commit.parents.length) {
      description.append(openChangesIcon(commit.oid, commit.subject, options.onOpenChanges));
    }
    rowNode.append(element('span', 'cell graph-cell'), description);
    // The wall's rows: a short commit age (hidden by CSS when the card is narrow).
    if (!interactive) {
      const hash = text('code', commit.oid.slice(0, 7), 'cell hash');
      hash.title = commit.oid;
      rowNode.append(hash, ageNode(commit, 'cell age'));
      // A pointer target only: the card's title stays its one keyboard stop.
      const open = options.onOpen;
      if (open) rowNode.addEventListener('click', () => open(commit.oid));
    }
    if (interactive) {
      rowNode.append(
        dateCell(commit, options.dateMode ?? 'author'),
        text('span', commit.author, 'cell author'),
        text('code', commit.oid.slice(0, 8), 'cell hash'),
      );
      (rowNode.lastChild as HTMLElement).title = commit.oid;
      (rowNode.children[3] as HTMLElement).title = commit.author;
    }
    list.append(element('li', '', [rowNode]));
    if (selected && gap) {
      const panel = element('li', 'details-row');
      panel.append(renderCommitPanel(commit, options.details ?? null, {
        close: options.onCloseDetails ?? (() => undefined),
        isLoaded: (oid) => byOid.has(oid),
        lane: laneClass(node.lane),
        resolveHash: (prefix) => {
          const found = [...byOid.keys()].filter((oid) => oid.startsWith(prefix));
          return found.length === 1 ? found[0] : null;
        },
        openFile: (path) => options.onOpenFile?.(commit.oid, path),
        openPullRequest: options.onOpenPullRequest,
        openAllChanges: options.onOpenChanges ? () => options.onOpenChanges!(commit.oid) : undefined,
        openParent: (oid) => {
          options.onSelect(oid);
          // The table is rebuilt by the selection; bring the parent's row into view.
          commitTable()?.reveal(oid, 'nearest')?.focus({ preventScroll: true });
        },
      }));
      list.append(panel);
    }
  }

  const container = element('div', `history${interactive ? '' : ' compact'}`);
  if (interactive) {
    const cells = ['Graph', 'Description', 'Date', 'Author', 'Commit'].map((label) => label === 'Date'
      ? dateHeader(options.dateMode ?? 'author', options.onDateMode)
      : text('span', label, `cell ${label.toLowerCase()}`));
    const head = element('div', 'history-head', cells);
    // The Date header can be a button, so the row is read out as a row of labels.
    if (!options.onDateMode) head.setAttribute('aria-hidden', 'true');
    container.append(head);
  }
  if (interactive && options.uncommitted) container.append(options.uncommitted);
  container.append(element('div', 'history-body', [root as unknown as Node, list]));
  // CSSOM (allowed under the CSP, unlike inline style attributes).
  container.style.setProperty('--row', `${row}px`);
  container.style.setProperty('--graph-w', `${Math.max(width, interactive ? 56 : 24)}px`);
  container.style.setProperty('--details-h', `${gap}px`);
  container.setAttribute('role', 'group');
  container.setAttribute('aria-label', 'Commit graph');
  if (!interactive) rowLanes.set(container, { first: view.start, lanes: laneExtents(view) });
  return container;
}
