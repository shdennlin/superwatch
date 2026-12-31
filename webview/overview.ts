/** The Overview table: one row per repository occurrence (tree order from parent IDs,
 * never basenames) and one child row per registered worktree. Every state is shown
 * as text; colour only reinforces it. */
import type { Checkout, Counts, Field, Repository, Snapshot } from '../src/backend/contracts';
import { button, changesIcon, element, text } from './dom';
import { hostLink } from './hostlink';
import { branchPill, currentBranchGroups } from './branch-colors';
import { DEFAULT_TICKET_PATTERN, featureName, featuresOf, groupByFeature, placeLooseBranches, type Feature, type LooseRef } from '../src/features';
import { ago } from '../src/pulls';
import { recencyBucket, shortAge } from '../src/age';
import { moveColumn, pairOpenPr, stepColumn } from '../src/pages/columns';
import { formatDate, worktreeMark } from './graph';
import { checkChips, OFF, reviewChip, type ActionRun, type Chip, type GitHubView, type OpenPullRequest as GitHubPullRequest, type RunState } from '../src/github';
import { branchName, markSearch, searchBox, searchKey } from './search';
import { checkoutTags, cleanupStates, untouchedClone, type Cleanup, type CleanupKind, type CheckoutTag } from '../src/pages/workspaces';
import { linkedName, resolveGroup, type RepoGroup } from '../src/pages/groups';
import { GROUP_BY, type GroupBy } from '../src/pages/model';
import { keyboardMove, moved, sortable } from './reorder';

export interface OverviewActions {
  /** Open the repository page on one commit (a branch without a worktree). */
  openCommit?(repoId: string, checkoutId: string, oid: string): void;
  /** Open the repository page on one commit (a branch without a worktree). */
  openCommit?(repoId: string, checkoutId: string, oid: string): void;
  openRepository(repoId: string, checkoutId: string | null): void;
  /** The checkout's hosted repository in the browser (only rows with a hosted remote offer it). */
  openRepositoryOnHost?(repoId: string, checkoutId: string): void;
  toggleWorktrees(repoId: string): void;
  /** The Base column's number was clicked: what the checkout changed since it left its base. */
  compare?(repoId: string, checkoutId: string): void;
  openPullRequest?(repoId: string, checkoutId: string, number: number): void;
  /** Open a GitHub Actions run of the checkout's branch. */
  openRun?(repoId: string, checkoutId: string, runId: number): void;
  /** Open the page that shows every workflow of the checkout's branch at once. */
  openRuns?(repoId: string, checkoutId: string): void;
  /** A column was resized (pixels), or reset to fit its content (`null`). */
  setColumnWidth?(column: string, width: number | null): void;
  /** The whole column order (every hideable column once), after a drag or Alt+arrow move. */
  setColumnOrder?(columns: string[]): void;
  /** A feature badge was clicked: highlight that feature's rows, or `null` to clear it. */
  selectFeature?(branch: string | null): void;
}
/** Open pull request `number` of a checkout's hosted repository. */
export type OpenPullRequest = (checkoutId: string, number: number) => void;
/** Open run `runId` of a checkout's branch on GitHub. */
/** Opens one run, or with `null` the page of every run of the checkout's branch. */
export type OpenRun = (checkoutId: string, runId: number | null) => void;

const COLUMNS = [
  ['repository', 'Repository'], ['branch', 'Branch'], ['status', 'Status'], ['upstream', 'Upstream'],
  ['base', 'Base'], ['pointer', 'Pointer'], ['pr', 'Base PR'], ['updated', 'Last update'],
] as const;

const short = (oid: string) => oid.slice(0, 7);

/** Depth-first order following parent IDs, keeping snapshot order among siblings. */
export function treeOrder(snapshot: Snapshot): { repo: Repository; depth: number }[] {
  const children = new Map<string | null, Repository[]>();
  for (const repo of snapshot.repositories) {
    const list = children.get(repo.parentId) ?? [];
    list.push(repo);
    children.set(repo.parentId, list);
  }
  const out: { repo: Repository; depth: number }[] = [];
  const visit = (parent: string | null, depth: number) => {
    for (const repo of children.get(parent) ?? []) {
      out.push({ repo, depth });
      visit(repo.id, depth + 1);
    }
  };
  visit(null, 0);
  return out;
}

function notExact(field: Field<unknown>): string | null {
  if (field.state === 'unavailable') return 'unavailable';
  if (field.state === 'incomplete') return `incomplete (${field.reason})`;
  return null;
}

function reasonTitle(field: Field<unknown>): string {
  return field.state === 'exact' ? '' : field.message;
}

function cell(column: string, content: string | Node[], title = ''): HTMLTableCellElement {
  const td = element('td');
  td.dataset.column = column;
  if (typeof content === 'string') td.textContent = content; else td.append(...content);
  if (title) td.title = title;
  return td;
}

function branchCell(checkout: Checkout): HTMLTableCellElement {
  const b = checkout.branch;
  if (b.state === 'exact') {
    return cell('branch', [branchPill(b.value)]);
  }
  if (b.state === 'unavailable' && b.reason === 'detached') {
    // Orange like any branch outside the main and integration groups.
    return cell('branch', [branchPill(null)], b.message);
  }
  return cell('branch', [text('span', notExact(b) ?? '', 'muted')], reasonTitle(b));
}

const STATUS_MARKS = [['staged', '+'], ['modified', '!'], ['untracked', '?'], ['conflicts', '=']] as const;
/** Legend for the marks, on the Status column header. */
export const STATUS_LEGEND = '+N staged · !N modified · ?N untracked · =N conflicts · ✓ clean '
  + '(counted like git status lines; an untracked folder counts once)';
export type StatusFlags = { staged: number; modified: number; untracked: number; conflicts: number };

/** Working-tree status as prompt-style marks with counts (`+3 !15 ?4 =1`; a quiet `✓`
 * when clean). Each mark has its own colour; the words are the tooltip and the
 * accessible name, so colour and glyph are never the only cue. */
export function statusMarks(status: StatusFlags): HTMLElement {
  const flags = STATUS_MARKS.filter(([key]) => status[key] > 0);
  const words = flags.length ? flags.map(([key]) => `${status[key]} ${key}`).join(', ') : 'clean';
  const node = element('span', `status-marks${flags.length ? '' : ' clean'}`, flags.length
    ? flags.map(([key, mark]) => text('span', `${mark}${status[key]}`, `mark ${key}`))
    : [text('span', '✓', 'mark clean')]);
  node.setAttribute('role', 'img');
  node.setAttribute('aria-label', words);
  node.title = words;
  return node;
}

function statusCell(checkout: Checkout): HTMLTableCellElement {
  const s = checkout.status;
  if (s.state !== 'exact') return cell('status', [text('span', notExact(s) ?? '', 'muted')], reasonTitle(s));
  return cell('status', [statusMarks(s.value)]);
}

/** `↑7 ↓1`: zero counts are quiet, nonzero counts stand out; read as words by assistive tech. */
export function aheadBehind(counts: Counts): HTMLElement {
  const node = element('span', `ab${counts.ahead || counts.behind ? '' : ' synced'}`, [
    text('span', `↑${counts.ahead}`, counts.ahead ? 'up' : 'zero'),
    text('span', `↓${counts.behind}`, counts.behind ? 'down' : 'zero'),
  ]);
  const ref = counts.ref.replace(/^refs\/remotes\//, '');
  node.setAttribute('role', 'img');
  node.setAttribute('aria-label', `${counts.ahead} ahead, ${counts.behind} behind ${ref}`);
  return node;
}

/** The base ref of a checkout as it is shown (`origin/develop`), or `null` when it cannot be read. */
const baseName = (checkout: Checkout): string | null =>
  (checkout.base.state === 'exact' ? checkout.base.value.ref.replace(/^refs\/remotes\//, '') : null);

/** The one-click comparison with the base, then the way to pick another branch. Without a
 * readable base only the second is offered. */
export function compareButtons(checkout: Checkout, compare: (pick: boolean) => void, iconOnly = false, kind = ''): HTMLButtonElement[] {
  const base = baseName(checkout);
  const branch = checkout.branch.state === 'exact' ? checkout.branch.value : 'HEAD';
  const other = button('▾', `Compare ${branch} with another branch`, () => compare(true), `${kind}compare-branch compare-other`);
  other.title = 'Compare with another branch…';
  if (base === null) return [other];
  const main = button('', `Compare ${branch} with ${base}`, () => compare(false), `${kind}compare-branch`);
  main.append(changesIcon());
  if (!iconOnly) main.append(` Compare with ${base}`);
  main.title = `What ${branch} changed since it left ${base}`;
  return [main, other];
}

/** The Overview's way to the diff, beside the number: the branch against its base. */
function diffIcon(branch: string, base: string, compare: () => void): HTMLButtonElement {
  const node = button('', `Diff ${branch} against ${base}`, compare, 'base-diff icon-button');
  node.title = `Diff against ${base}: what ${branch} changed since it left it`;
  // The number is the keyboard's stop; this is the mouse's visible one.
  node.tabIndex = -1;
  node.append(changesIcon());
  return node;
}

/** `iconFor` names the branch when the cell also gets the diff icon (the Overview table). */
function countsCell(column: 'upstream' | 'base', field: Field<Counts>, compare?: () => void,
  iconFor: string | null = null): HTMLTableCellElement {
  if (field.state !== 'exact') return cell(column, [text('span', notExact(field) ?? '', 'muted')], reasonTitle(field));
  const { ref, oid } = field.value;
  const name = ref.replace(/^refs\/remotes\//, '');
  // Commits ahead of the base: the number opens what they changed.
  if (compare && field.value.ahead > 0) {
    const open = button('', `${field.value.ahead} ahead, ${field.value.behind} behind ${name}: show the changes`, compare, 'link base-compare');
    open.append(aheadBehind(field.value));
    return cell(column, iconFor === null ? [open] : [open, diffIcon(iconFor, name, compare)],
      `Show the changes since ${name} (${ref} at ${short(oid)})`);
  }
  return cell(column, [aheadBehind(field.value)], `${ref} at ${short(oid)}`);
}

/** When HEAD's commit was made: the exact age, coloured by recency bucket (<6h, <1d, <5d,
 * <14d, >14d); the full date and age on hover. */
function updatedCell(checkout: Checkout): HTMLTableCellElement {
  const time = checkout.headTime;
  if (time.state !== 'exact') return cell('updated', [text('span', notExact(time) ?? '', 'muted')], reasonTitle(time));
  const now = Date.now();
  const age = shortAge(time.value, now);
  const { level } = recencyBucket(time.value, now);
  return cell('updated', [text('span', age, `recency recency-${level}`)],
    `Last commit ${formatDate(time.value)} (${age === 'now' ? 'just now' : `${age} ago`})`);
}

/** Column help for the pointer verdict. */
export const POINTER_LEGEND = 'Whether the commit the superproject records is on the base (✓ yes, ✗ no, ? cannot tell). '
  + '↑N ↓M: the checkout is N commits ahead of and M behind the recorded one; a checkout that moved is shown by the arrows, or a warning.';

/** The pointer in a few characters: `✓`, `✓ moved`, `✗ not on base`, `? shallow`, `—` for
 * the root or a repository no commit records. The recorded commit, its date and subject are in `title`; `words` is the
 * accessible name. `null` when the pointer itself could not be read. */
export function pointerSummary(repo: Repository, checkout: Checkout | undefined):
  { glyph: string; text: string; words: string; tone: string; title: string; arrows: string } | null {
  const p = repo.pointer;
  if (p === null && repo.parentId !== null) {
    // Found on disk inside its parent's folder, recorded by no commit.
    return { glyph: '—', text: '', words: 'not recorded by a commit', tone: 'muted',
      title: 'Not recorded by a commit: a repository in this folder (untracked or ignored), shown at its own HEAD', arrows: '' };
  }
  if (p === null) return { glyph: '—', text: '', words: 'no pointer (root)', tone: 'muted', title: 'Not applicable: the root has no recorded pointer', arrows: '' };
  if (p.state !== 'exact') return null;
  const a = p.value.ancestor;
  const moved = checkout?.mismatch.state === 'exact' && checkout.mismatch.value;
  const [glyph, label, tone, verdict] = a.state === 'exact'
    ? (a.value ? ['✓', '', moved ? 'warning' : 'ok', 'on base'] : ['✗', 'not on base', 'error', 'not on base'])
    : ['?', a.reason, 'warning', `cannot tell (${a.reason})`];
  // How far the checkout moved from the recorded commit, when the core could count it.
  const counts = checkout?.pointerCounts.state === 'exact' ? checkout.pointerCounts.value : null;
  const arrows = counts ? [counts.ahead ? `↑${counts.ahead}` : '', counts.behind ? `↓${counts.behind}` : ''].filter(Boolean).join(' ') : '';
  // The arrows show the move; the word is in the title and the accessible name only.
  const movedText = arrows;
  const plural = (n: number) => `${n} commit${n === 1 ? '' : 's'}`;
  const movedWords = counts
    ? `checkout moved ${[counts.ahead ? `${counts.ahead} ahead` : '', counts.behind ? `${counts.behind} behind` : ''].filter(Boolean).join(', ')}`
    : 'checkout moved';
  const words = [verdict, ...(moved ? [movedWords] : [])].join(', ');
  const movedLine = !moved ? [] : counts
    ? [`moved: the checkout is ${plural(counts.ahead)} ahead of and ${plural(counts.behind)} behind the recorded commit`]
    : [`moved: the checkout is at a different commit than the recorded one${checkout?.pointerCounts.state === 'exact' ? ''
      : ` (${checkout?.pointerCounts.message ?? 'not counted'})`}`];
  const title = [`Recorded ${p.value.oid} · ${p.value.date}`, p.value.subject,
    `Verdict: ${verdict}${a.state === 'exact' ? '' : ` — ${a.message}`}`, ...movedLine].join('\n');
  // `✗ not on base` already names the problem; a move is added only to a ✓ or ?.
  const text = a.state === 'exact' && !a.value ? label
    : a.state === 'exact' ? (moved ? movedText : '')
    : [label, ...(moved ? [movedText] : [])].filter(Boolean).join(' ');
  // The move alone (`↑3 ↓1`), for places too small for the word.
  return { glyph, text, words, tone, title, arrows: moved ? arrows : '' };
}

function pointerCell(repo: Repository, checkout: Checkout | undefined): HTMLTableCellElement {
  const p = repo.pointer;
  const summary = pointerSummary(repo, checkout);
  if (!summary) return cell('pointer', [text('span', p && p.state !== 'exact' ? notExact(p) ?? '' : '', 'muted')], p && p.state !== 'exact' ? p.message : '');
  const node = element('span', `verdict ${summary.tone}`, [text('span', summary.glyph, 'glyph'),
    ...(summary.text ? [text('span', ` ${summary.text}`, 'words')] : [])]);
  node.setAttribute('role', 'img');
  node.setAttribute('aria-label', summary.words);
  return cell('pointer', [node], summary.title);
}

/** Upstream counts; without an upstream (detached HEAD, a branch never pushed) the
 * cell warns when no remote-tracking ref contains HEAD, the one case the counts miss.
 * `unpushed: false` keeps the plain reason (the repository page shows its graph). */
function upstreamCell(checkout: Checkout, unpushed: boolean): HTMLTableCellElement {
  const upstream = checkout.upstream;
  const u = checkout.unpushed;
  if (upstream.state === 'exact' || !unpushed || u.state !== 'exact' || !u.value.warning) {
    return countsCell('upstream', upstream);
  }
  const { count, recent, more } = u.value;
  const list = element('ul', 'preview', recent.map((c) => {
    const item = element('li', '', [text('code', short(c.oid), 'hash'), text('span', ` ${c.subject}`)]);
    item.title = c.subject;
    return item;
  }));
  if (more > 0) list.append(text('li', `… +${more} more`, 'more'));
  const details = element('details', 'unpushed', [text('summary', '⚠ unpushed', 'warning'), list]);
  return cell('upstream', [details], `No upstream (${upstream.message}) and no remote-tracking branch contains HEAD; `
    + `${count} commit${count === 1 ? '' : 's'} ahead of base, newest listed.`);
}

/** The newest pull request merged into the base (from local merge and squash subjects),
 * as a link when the repository has a hosted remote; the tooltip lists the recent ones. */
function lastPrCell(checkout: Checkout, open: OpenPullRequest | undefined): HTMLTableCellElement {
  const prs = checkout.pullRequests;
  if (prs.state !== 'exact') return cell('pr', [text('span', notExact(prs) ?? '', 'muted')], reasonTitle(prs));
  const [newest] = prs.value.recent;
  if (!newest) {
    return cell('pr', [text('span', 'none', 'muted')],
      `No merged pull request in the newest ${prs.value.scanned} first-parent commits of the base`);
  }
  const now = Date.now();
  const label = `#${newest.number}`;
  const number = open && checkout.web
    ? button(label, `Open pull request ${label}`, () => open(checkout.id, newest.number), 'link pr')
    : text('span', label, 'pr');
  const list = prs.value.recent.map((pr) => `#${pr.number} ${pr.subject} (${ago(pr.time, now)})`).join('\n');
  return cell('pr', [number, text('span', ` · ${ago(newest.time, now)}`, 'muted')], `Merged into the base, newest first:\n${list}`);
}

export function checkoutCells(repo: Repository, checkout: Checkout | undefined, unpushed = true,
  openPullRequest?: OpenPullRequest, compare?: () => void, icon = false): HTMLTableCellElement[] {
  if (!checkout) {
    const empty = (column: string) => cell(column, [text('span', 'unavailable', 'muted')], 'no readable checkout');
    return [empty('branch'), empty('status'), empty('upstream'), empty('base'), pointerCell(repo, undefined), empty('pr'),
      empty('updated')];
  }
  const upstream = upstreamCell(checkout, unpushed);
  if (repo.lastFetch !== undefined) {
    const age = shortAge(repo.lastFetch, Date.now());
    upstream.title += `${upstream.title ? ' · ' : ''}Last fetch ${age === 'now' ? 'just now' : `${age} ago`}`;
  }
  return [branchCell(checkout), statusCell(checkout), upstream,
    countsCell('base', checkout.base, compare, icon ? branchName(checkout) || 'HEAD' : null), pointerCell(repo, checkout), lastPrCell(checkout, openPullRequest),
    updatedCell(checkout)];
}

const CHECKS: Record<NonNullable<GitHubPullRequest['checks']>, [string, string, string]> = {
  success: ['✓', 'ok', 'checks passing'], failure: ['✗', 'error', 'checks failing'], pending: ['●', 'pending', 'checks running'],
};
const REVIEW: Record<NonNullable<GitHubPullRequest['review']>, string> = {
  approved: 'approved', changesRequested: 'changes requested', reviewRequired: 'review required',
};
const clock = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

/** The open pull request of the checkout's branch on GitHub, with its CI status. */
function openPrCell(checkout: Checkout | undefined, view: GitHubView, open: OpenPullRequest | undefined): HTMLTableCellElement {
  if (!checkout) return cell('openPr', [text('span', '—', 'muted')], 'no readable checkout');
  if (Object.hasOwn(view.byCheckout, checkout.id)) {
    const pr = view.byCheckout[checkout.id];
    if (!pr) {
      // No open pull request: the newest one merged from this branch, if GitHub has one.
      const merged = view.merged[checkout.id];
      if (!merged) return cell('openPr', [text('span', 'none', 'muted')], 'No open pull request for this branch on GitHub');
      const label = `#${merged.number}`;
      const link = open && checkout.web
        ? button(label, `Open pull request ${label}`, () => open(checkout.id, merged.number), 'link pr')
        : text('span', label, 'pr');
      return cell('openPr', [text('span', 'merged ', 'muted'), link], `Merged pull request ${label}: ${merged.title}`);
    }
    const label = `#${pr.number}`;
    const parts: Node[] = [open && checkout.web
      ? button(label, `Open pull request ${label}`, () => open(checkout.id, pr.number), 'link pr')
      : text('span', label, 'pr')];
    if (pr.checks) {
      const [glyph, tone, words] = CHECKS[pr.checks];
      const mark = text('span', glyph, `checks ${tone}`);
      mark.setAttribute('role', 'img');
      mark.setAttribute('aria-label', words);
      parts.push(mark);
    }
    if (pr.draft) parts.push(text('span', 'draft', 'muted'));
    // The facts show at once on hover (the shared popover), not after a native tooltip's delay.
    const checks = pr.runs ? checkChips(pr.runs) : [pr.checks
      ? { tone: CHECKS[pr.checks][1] as Chip['tone'], glyph: CHECKS[pr.checks][0], label: CHECKS[pr.checks][2] }
      : { tone: 'muted' as const, glyph: '', label: 'none reported' }];
    const review = reviewChip(pr.review);
    const lines: Node[] = [
      text('strong', pr.title, 'popover-title'),
      popoverRow('Checks', checks),
      popoverRow('Review', [review, ...(pr.draft ? [{ tone: 'muted' as const, glyph: '', label: 'draft' }] : [])]),
    ];
    const td = cell('openPr', [element('span', 'open-pr', parts), popover(lines)]);
    td.classList.add('has-popover');
    return td;
  }
  const reason = view.skipped[checkout.id];
  if (reason) return cell('openPr', [text('span', '—', 'muted')], `Not asked: ${reason}`);
  return cell('openPr', [text('span', '…', 'muted')], view.status === 'loading' ? 'Asking GitHub…' : 'Not checked yet');
}

const RUN_MARK: Record<RunState, [glyph: string, tone: Chip['tone'], words: string]> = {
  success: ['✓', 'ok', 'passed'], failure: ['✗', 'error', 'failed'], pending: ['●', 'pending', 'running'], neutral: ['–', 'muted', 'skipped'],
};
const runAge = (run: ActionRun) => shortAge(Date.parse(run.at) / 1000, Date.now());

/** What a row's GitHub cells say, as search fields: the pull request (its number as "#12" and
 * "pr 12", its title, "draft", the review and checks words) and the CI runs (the word "ci", each
 * workflow, its result and its event). Searchable even while the Open PR and CI columns are hidden. */
function githubFields(checkout: Checkout | undefined, view: GitHubView): string[] {
  if (!checkout || view.status === 'off') return [];
  const fields: string[] = [];
  const pr = view.byCheckout[checkout.id];
  const merged = view.merged[checkout.id];
  if (pr) {
    fields.push(`#${pr.number} pr ${pr.number} pull request ${pr.title}`);
    if (pr.draft) fields.push('draft');
    if (pr.review) fields.push(REVIEW[pr.review]);
    if (pr.checks) fields.push(`checks ${CHECKS[pr.checks][2]}`);
  } else if (merged) {
    fields.push(`#${merged.number} pr ${merged.number} merged pull request ${merged.title}`);
  }
  const entry = view.actions[checkout.id];
  const branch = checkout.branch.state === 'exact' ? checkout.branch.value : null;
  if (entry && entry.branch === branch) {
    for (const run of entry.runs) {
      fields.push(`ci ${run.workflow} ${RUN_MARK[run.state][2]} ${run.result.replaceAll('_', ' ')} ${run.event.replaceAll('_', ' ')}`);
    }
  }
  return fields;
}

/** The newest GitHub Actions run of the checkout's branch (with or without a pull request); a
 * click opens the page of all its runs (the pull request's checks, else the branch's Actions
 * list), and hover lists the newest few, each of which opens that one run. */
function ciCell(checkout: Checkout | undefined, view: GitHubView, open: OpenRun | undefined): HTMLTableCellElement {
  if (!checkout) return cell('ci', [text('span', '—', 'muted')], 'no readable checkout');
  const reason = view.skipped[checkout.id];
  if (reason) return cell('ci', [text('span', '—', 'muted')], `Not asked: ${reason}`);
  const entry = view.actions[checkout.id];
  const branch = checkout.branch.state === 'exact' ? checkout.branch.value : null;
  if (!entry || entry.branch !== branch) {
    return cell('ci', [text('span', '…', 'muted')], view.status === 'error' ? 'Workflow runs not read' : 'Reading workflow runs…');
  }
  if (!entry.runs.length) {
    return cell('ci', [text('span', entry.error ? '—' : 'none', 'muted')],
      entry.error ?? 'No GitHub Actions runs for this branch');
  }
  const [newest] = entry.runs;
  const [glyph, tone, words] = RUN_MARK[newest.state];
  const age = runAge(newest);
  const mark = text('span', glyph, `checks ${tone}`);
  mark.setAttribute('aria-hidden', 'true');
  const name = `Show all workflow runs of ${branch ?? 'this branch'} on GitHub; newest: ${newest.workflow} ${words}, ${age === 'now' ? 'just now' : `${age} ago`}`;
  const lead = open ? button('', name, () => open(checkout.id, null), 'link ci-run') : element('span', 'ci-run');
  lead.append(mark, ' ', text('span', age, 'muted'));
  if (!open) lead.setAttribute('aria-label', name);
  const lines: Node[] = [text('strong', `Recent runs of ${branch ?? 'this branch'}`, 'popover-title')];
  for (const run of entry.runs) {
    const [g, t, w] = RUN_MARK[run.state];
    const runAgo = runAge(run);
    const glyphNode = text('span', g, `checks ${t}`);
    glyphNode.setAttribute('role', 'img');
    glyphNode.setAttribute('aria-label', w);
    const label = open
      ? button(run.workflow, `Open ${run.workflow} run on GitHub: ${w}, ${runAgo === 'now' ? 'just now' : `${runAgo} ago`}`, () => open(checkout.id, run.id), 'link popover-run-name')
      : text('span', run.workflow, 'popover-run-name');
    lines.push(element('span', 'popover-row popover-run', [glyphNode, label,
      text('span', `${run.result.replaceAll('_', ' ')} · ${run.event.replaceAll('_', ' ')} · ${runAgo === 'now' ? 'just now' : `${runAgo} ago`}`, 'muted')]));
  }
  if (entry.error) lines.push(text('span', `⚠ ${entry.error}`, 'popover-line warning'));
  const td = cell('ci', [element('span', 'ci', [lead]), popover(lines)]);
  td.classList.add('has-popover', 'interactive');
  return td;
}

/** A line above the Overview: a quiet hint while GitHub is off, otherwise when it needs
 * a sign-in, is being asked or failed. */
export function githubLine(view: GitHubView, signIn: () => void, openSetting: () => void): HTMLElement | null {
  if (view.status === 'off') {
    const hint = element('p', 'github-line muted', [
      text('span', 'Open pull requests and CI from GitHub are off. '),
      button('Turn on in Settings', 'Open the GitHub pull request setting', openSetting, 'link'),
    ]);
    hint.title = 'Superwatch reads local data only. Turning this on lets it ask GitHub, with your VS Code GitHub sign-in.';
    return hint;
  }
  if (view.status === 'signedOut') {
    return element('p', 'github-line', [
      text('span', view.error ? `GitHub: ${view.error}. ` : 'GitHub: sign in to show open pull requests. ', 'muted'),
      button('Sign in to GitHub', 'Sign in to GitHub', signIn, 'link'),
    ]);
  }
  if (view.status === 'error') {
    const alert = text('p', `GitHub: the last check failed: ${view.error ?? 'unknown error'}.${view.at ? ` Showing data from ${clock(view.at)}.` : ''}`,
      'github-line warning');
    alert.setAttribute('role', 'alert');
    return alert;
  }
  if (view.status === 'loading' && !view.at) return text('p', 'GitHub: asking for open pull requests…', 'github-line muted');
  return null;
}

/** How the Overview or a wall arranges repositories, and the state it needs. */
export type Arrangement = {
  groupBy: GroupBy;
  groups: readonly RepoGroup[];
  /** Ticket numbers that make checkouts one feature. */
  ticketPattern?: string;
  /** Section keys that are collapsed (browser only). */
  collapsed: ReadonlySet<string>;
  toggle(key: string): void;
  /** The user's order of checkouts within each section. */
  memberOrder: Readonly<Record<string, readonly string[]>>;
  /** Save a new order (absent: not reorderable). */
  reorderGroups?(names: string[]): void;
  reorderMembers?(section: string, ids: string[]): void;
};

export const memberId = (m: SectionMember) => m.checkout?.id ?? m.repo.id;

/** Drag and Alt+Shift+arrows for a member within its section. */
export function wireMember(node: HTMLElement, handle: HTMLElement, section: Section, member: SectionMember, arrangement: Arrangement,
  visible?: ReadonlySet<string>): void {
  const save = arrangement.reorderMembers;
  // Features come and go with their branches: no order of theirs is kept.
  if (!save || section.key.startsWith('feature')) return;
  const ids = section.members.map(memberId);
  const id = memberId(member);
  const commit = (from: string, to: string) => save(section.key, moved(ids, ids.indexOf(from), ids.indexOf(to)));
  sortable(node, { kind: 'member', list: section.key, id }, commit);
  // The keyboard steps over members this page does not show (a wall shows main checkouts).
  const shown = visible ? ids.filter((x) => visible.has(x)) : ids;
  keyboardMove(handle, (delta) => {
    const target = shown[shown.indexOf(id) + delta];
    if (target) commit(id, target);
  });
}

/** Drag and Alt+Shift+arrows for a group among groups (Other stays put). */
export function wireGroup(node: HTMLElement, handle: HTMLElement, section: Section, sections: readonly Section[], arrangement: Arrangement): void {
  const save = arrangement.reorderGroups;
  if (!save || !section.key.startsWith('group:')) return;
  const names = sections.filter((s) => s.key.startsWith('group:')).map((s) => s.key.slice('group:'.length));
  const name = section.key.slice('group:'.length);
  const commit = (from: string, to: string) => save(moved(names, names.indexOf(from), names.indexOf(to)));
  sortable(node, { kind: 'group', list: 'groups', id: name }, commit);
  keyboardMove(handle, (delta) => {
    const target = names[names.indexOf(name) + delta];
    if (target) commit(name, target);
  });
}
export type SectionMember = { repo: Repository; checkout: Checkout | undefined };
export type Section = { key: string; title: string; label: string; members: SectionMember[]; hint?: string;
  /** Said after the title, e.g. how many repositories a feature spans. */
  note?: string;
  /** Draw the rows like the tree: indented, worktrees under their repository. */
  tree?: boolean };


/** The colour of a section: each group takes the next lane colour; the rest are a neutral grey. */
export function sectionTone(section: Section, index: number): string {
  if (['rest', 'other', 'feature-done', 'feature-other'].includes(section.key)) return 'tone-other';
  return `lane-${index % 8}`;
}



const isLinked = (checkout: Checkout | undefined): boolean => checkout !== undefined && checkout.kind !== 'main';

/** Folder names of the linked checkouts of the snapshot being drawn. */
let tags: ReadonlyMap<string, CheckoutTag> = new Map();
let states: ReadonlyMap<string, Cleanup> = new Map();
const tagged = (checkout: Checkout) => ({ kind: checkout.kind, label: tags.get(checkout.id)?.tag ?? checkout.label });

const memberName = (m: SectionMember) => {
  const base = m.repo.relativePath === '.' ? 'superproject (root)' : m.repo.relativePath;
  return isLinked(m.checkout) ? `${base} · ${linkedName(tagged(m.checkout!))}` : base;
};

/** A linked worktree's name (or an independent clone's) as a tag after its repository. */
function linkedTag(checkout: Checkout, workspace?: string): HTMLElement | null {
  const clone = checkout.kind === 'clone';
  const { label } = tagged(checkout);
  // Under its workspace's heading the name says nothing new; only a clone still needs its mark.
  const implied = label === workspace;
  if (implied && !clone) return null;
  // The words are read and searched but not shown: the tag's mark and shape say them.
  const tag = element('span', `linked-tag${clone ? ' clone' : ''}`, [worktreeMark() as unknown as Node,
    text('span', clone ? 'clone in ' : 'worktree ', 'sr-only'), text('span', label, implied ? 'sr-only' : 'linked-label')]);
  tag.title = clone ? `Independent clone in ${label}: its own commits and branches`
    : `Linked worktree ${label} (Git name ${checkout.label})`;
  return tag;
}

/** A popover shown at once on hover or keyboard focus (CSS only, no delay). */
function popover(lines: Node[]): HTMLElement {
  const pop = element('span', 'popover', lines);
  pop.setAttribute('role', 'tooltip');
  return pop;
}

/** One coloured label: `✓ 3 passed`, `● running`; a muted chip has no glyph. */
function chipNode(chip: Chip): HTMLElement {
  const node = element('span', `popover-chip ${chip.tone}`);
  if (chip.glyph) node.append(text('span', chip.glyph, 'glyph'));
  node.append(chip.label);
  return node;
}

/** A labelled row of chips in the PR popover: `Checks  ✓ 3 passed  ● 1 running  4 total`. */
function popoverRow(label: string, chips: Chip[]): HTMLElement {
  return element('span', 'popover-row', [text('span', label, 'popover-label'), ...chips.map(chipNode)]);
}


/** Sections for Groups (each group, then the rest) or Feature. Members keep tree order; a
 * checkout in several groups is in each. `null` for Tree. */
export function arrange(snapshot: Snapshot, groupBy: GroupBy, groups: readonly RepoGroup[], github: GitHubView = OFF,
  memberOrder: Readonly<Record<string, readonly string[]>> = {},
  ticketPattern = DEFAULT_TICKET_PATTERN): Section[] | null {
  if (groupBy === 'feature') return featureSections(snapshot, github, ticketPattern);
  const arranged = arrangeSections(snapshot, groupBy, groups);
  // The user's order first (by checkout ID), then the rest in tree order.
  return arranged?.map((section) => {
    const order = memberOrder[section.key] ?? [];
    const rank = (m: SectionMember) => { const i = order.indexOf(memberId(m)); return i < 0 ? Number.MAX_SAFE_INTEGER : i; };
    return { ...section, members: section.members.map((m, i) => ({ m, i })).sort((a, b) => rank(a.m) - rank(b.m) || a.i - b.i).map(({ m }) => m) };
  }) ?? null;
}

/** "7 features · 2 can be removed": how much is in progress, at a glance. */
export function featureTally(snapshot: Snapshot, github: GitHubView, ticketPattern = DEFAULT_TICKET_PATTERN): string {
  const { total, ready } = groupByFeature(treeOrder(snapshot).map(({ repo }) => repo), currentBranchGroups(), ticketPattern, github).tally;
  return `${total} feature${total === 1 ? '' : 's'} · ${ready} can be removed`;
}

/** "✓ can remove", or what is in the way; `null` without a linked checkout. */
function verdict(members: readonly SectionMember[], github: GitHubView, snapshot: Snapshot): string | null {
  const all = cleanupStates(snapshot, github);
  const linked = members.flatMap((m) => (isLinked(m.checkout) ? [all.get(m.checkout!.id)!.state] : []));
  if (!linked.length) return null;
  const words: [CleanupKind, string][] = [['uncommitted', 'uncommitted'], ['unpushed', 'unpushed'], ['stash', 'with a stash'],
    ['ignored', 'with ignored files'], ['holds', 'holding unfinished work'], ['merged-check', 'merged PR to check'],
    ['unmerged', 'not merged'], ['fresh', 'to check'], ['locked', 'locked'], ['unknown', 'unknown']];
  const found = words.flatMap(([state, word]) => {
    const n = linked.filter((s) => s === state).length;
    return n ? [`${n} ${word}`] : [];
  });
  return found.length ? found.join(' · ') : '✓ can remove';
}

/** Each feature, then finished worktrees, then everything else. */
function featureSections(snapshot: Snapshot, github: GitHubView, ticketPattern: string): Section[] {
  const { features, done, other } = groupByFeature(treeOrder(snapshot).map(({ repo }) => repo), currentBranchGroups(), ticketPattern, github);
  const members = (list: typeof done): SectionMember[] => [...list];
  const sections: Section[] = features.map((f) => {
    const own = members(f.members);
    const state = verdict(own, github, snapshot);
    return { key: `feature:${f.key}`, title: f.title, label: `Feature ${f.title}`, members: own,
      note: [`${f.repos} repo${f.repos === 1 ? '' : 's'}`, ...(f.done ? [`${f.done} probably done`] : []), ...(state ? [state] : [])].join(' · ') };
  });
  if (done.length) {
    sections.push({ key: 'feature-done', title: 'Probably done', label: 'Probably done', members: members(done),
      hint: 'Worktrees whose pull request is merged, with nothing uncommitted and no commit their base lacks. A squash merge is not recognised.' });
  }
  if (other.length) {
    sections.push({ key: 'feature-other', title: 'Other', label: 'Other checkouts', members: members(other), tree: true,
      hint: 'No ticket number or branch name (without its prefix) shared with another checkout' });
  }
  return sections;
}

function arrangeSections(snapshot: Snapshot, groupBy: GroupBy, groups: readonly RepoGroup[]): Section[] | null {
  if (groupBy !== 'groups') return null;
  const order = new Map(treeOrder(snapshot).map(({ repo }, i) => [repo.id, i]));
  const byTree = (a: SectionMember, b: SectionMember) => (order.get(a.repo.id) ?? 0) - (order.get(b.repo.id) ?? 0)
    || Number(isLinked(a.checkout)) - Number(isLinked(b.checkout));
  const mains = treeOrder(snapshot).map(({ repo }): SectionMember =>
    ({ repo, checkout: repo.checkouts.find((c) => c.kind === 'main') ?? repo.checkouts[0] }));
  const grouped = new Set<string>();
  const sections: Section[] = groups.map((g) => {
    const { members, unresolved } = resolveGroup(snapshot, groups, g.name);
    for (const m of members) grouped.add(m.checkout.id);
    return {
      key: `group:${g.name}`, title: `@${g.name}`, label: `Group ${g.name}`,
      members: [...members].sort(byTree),
      hint: [g.source === 'settings' ? 'From the superwatch.repoGroups setting' : 'Made in Superwatch',
        ...(unresolved.length ? [`Not found: ${unresolved.join(', ')}`] : [])].join('. '),
    };
  });
  const rest = mains.filter((m) => !m.checkout || !grouped.has(m.checkout.id));
  if (rest.length) sections.push({ key: 'other', title: 'Other', label: 'Other repositories', members: rest, hint: 'Not in any group' });
  return sections;
}

const GROUP_BY_LABELS: Record<GroupBy, string> = { tree: 'Tree', groups: 'Groups', attention: 'Needs attention (removed)', feature: 'Feature', workspace: 'Workspace' };
let groupBySequence = 0;

/** "Group by" with the page's `options`, and "Edit groups…". */
export function groupByControl(value: GroupBy, onChange: (value: GroupBy) => void, onEdit: (() => void) | undefined,
  problems: readonly string[] = [], options: readonly GroupBy[] = GROUP_BY, ticketProblem: string | null = null,
  tally: string | null = null): HTMLElement {
  const select = element('select', 'dropdown');
  select.id = `group-by-${++groupBySequence}`;
  for (const option of options) {
    const node = element('option');
    node.value = option;
    node.textContent = GROUP_BY_LABELS[option];
    node.selected = option === value;
    select.append(node);
  }
  select.addEventListener('change', () => onChange(select.value as GroupBy));
  const label = text('label', 'Group by');
  label.setAttribute('for', select.id);
  const parts: Node[] = [label, select];
  if (onEdit) parts.push(button('Edit groups…', 'Edit repository groups', onEdit, 'opens-list'));
  if (tally) parts.push(text('span', tally, 'muted tally'));
  if (problems.length) {
    const warn = text('span', `⚠ ${problems.length} problem${problems.length === 1 ? '' : 's'} in superwatch.repoGroups`, 'warning');
    warn.title = problems.join('\n');
    parts.push(warn);
  }
  if (ticketProblem && value === 'feature') {
    const warn = text('span', '⚠ superwatch.ticketPattern is not usable', 'warning');
    warn.title = ticketProblem;
    parts.push(warn);
  }
  return element('div', 'group-by tool', parts);
}

/** A collapsible section heading: name, count, and where from. */
export function sectionToggle(section: Section, arrangement: Arrangement): HTMLButtonElement {
  const open = !arrangement.collapsed.has(section.key);
  const toggle = button(`${open ? '▾' : '▸'} ${section.title} · ${section.members.length}`,
    `${open ? 'Hide' : 'Show'} ${section.label}`, () => arrangement.toggle(section.key), 'section-toggle');
  toggle.setAttribute('aria-expanded', String(open));
  if (section.hint) toggle.title = section.hint;
  return toggle;
}

export function renderOverview(snapshot: Snapshot, collapsed: ReadonlySet<string>, actions: OverviewActions,
  github: GitHubView = OFF, arrangement?: Arrangement, hidden: ReadonlySet<string> = new Set(),
  widths: Readonly<Record<string, number>> = {}, order: readonly string[] = DEFAULT_ORDER, query = '',
  selectedFeature: string | null = null): HTMLElement {
  // Grouped by feature, the sections already say what the badges would.
  const features = arrangement?.groupBy === 'feature' ? new Map<string, Feature>() : featuresOf(snapshot, currentBranchGroups());
  const selected = selectedFeature !== null && features.has(selectedFeature) ? selectedFeature : null;
  tags = checkoutTags(snapshot);
  states = cleanupStates(snapshot, github);
  const table = sizeColumns(overviewTable(snapshot, collapsed, actions, github, arrangement, hidden, order,
    { features, selected }), widths, actions.setColumnWidth);
  // An outline: the cells still to be read show as moving bars, and nothing is judged yet.
  if (snapshot.partial) {
    table.classList.add('partial');
    table.setAttribute('aria-busy', 'true');
  }
  markSearch(table, 'tr[data-kind]', query);
  return table;
}

/** The features shared by several repositories, and the one the user picked to highlight. */
interface FeatureView { features: ReadonlyMap<string, Feature>; selected: string | null }

/** Marks a row whose checkout is on a shared feature with a badge by the branch pill ("N repos",
 * in the feature's colour) that highlights every row of the feature. */
function markFeature(tr: HTMLElement, checkout: Checkout | undefined, view: FeatureView, actions: OverviewActions): void {
  const branch = checkout?.branch.state === 'exact' ? featureName(checkout.branch.value, currentBranchGroups()) : null;
  const feature = branch === null ? undefined : view.features.get(branch);
  if (!feature) return;
  tr.dataset.feature = feature.name;
  tr.style.setProperty('--feature', `var(--sw-feature-${feature.color})`);
  const on = view.selected === feature.name;
  tr.classList.toggle('feature-on', on);
  const cell = tr.querySelector('td[data-column="branch"]');
  if (!cell) return;
  const badge = button(`${feature.repos} repos`, `${on ? 'Stop highlighting' : 'Highlight'} the ${feature.repos} repositories on ${feature.name}`,
    () => actions.selectFeature?.(on ? null : feature.name), 'feature-badge');
  badge.setAttribute('aria-pressed', String(on));
  badge.title = `${feature.name} is checked out in ${feature.repos} repositories (branch names compared without their prefix)`;
  cell.append(badge);
}

/** Whether a linked checkout can be removed, beside its name. */
function cleanupChip(checkout: Checkout): HTMLElement {
  const { state, label, detail } = states.get(checkout.id)!;
  const chip = text('span', label, `cleanup cleanup-${state}`);
  chip.title = checkout.kind === 'clone'
    ? `${detail}. It goes with the worktree that holds it` : detail;
  return chip;
}

/** A clone that folds away: nothing done in it and nothing to lose. */
const folds = (checkout: Checkout) => untouchedClone(checkout) && states.get(checkout.id)?.state === 'ready';

/** A toggle for something not listed until asked for (untouched clones, loose branches). */
function revealToggle(words: string, key: string, arrangement: Arrangement, hint: string): HTMLButtonElement {
  const open = arrangement.collapsed.has(key);
  const toggle = button(`${open ? '▾' : '▸'} ${words}`, `${open ? 'Hide' : 'Show'} ${words}`, () => {
    arrangement.toggle(key);
    // The list can open below the view: bring it in, so the click is seen to do something.
    if (!open) document.querySelector(`[data-loose="${CSS.escape(key)}"]`)?.scrollIntoView({ block: 'nearest' });
  }, 'section-toggle fold-toggle');
  toggle.setAttribute('aria-expanded', String(open));
  toggle.dataset.focusKey = key;
  toggle.title = hint;
  return toggle;
}

const looseWords = (n: number) => `${n} branch${n === 1 ? '' : 'es'} without a worktree`;
const LOOSE_HINT = 'Local branches with commits their base lacks, checked out in no folder';

/** The revealed branches: a line per repository, each branch a pill that goes to its newest
 * commit in that repository's graph. */
function looseRow(branches: readonly LooseRef[], key: string, span: number, actions: OverviewActions): HTMLElement {
  const repos = new Map<string, LooseRef[]>();
  for (const branch of branches) repos.set(branch.repo.id, [...repos.get(branch.repo.id) ?? [], branch]);
  const lines = [...repos.values()].map((own) => {
    const { repo } = own[0];
    const main = repo.checkouts.find((c) => c.kind === 'main');
    const where = repo.relativePath === '.' ? 'superproject' : repo.relativePath;
    const pills = own.map(({ name, tip }) => {
      const pill = button(name, `Open ${where} at branch ${name}`, () => {
        if (main && tip && actions.openCommit) actions.openCommit(repo.id, main.id, tip);
        else actions.openRepository(repo.id, main?.id ?? null);
      }, 'loose-branch');
      pill.title = `${name} · newest commit ${tip.slice(0, 7)}`;
      return pill;
    });
    return element('div', 'loose-repo', [text('span', where, 'loose-where'), element('span', 'loose-pills', pills)]);
  });
  const cell = element('td', 'fold loose-list', [element('div', 'loose-panel', lines)]);
  cell.colSpan = span;
  const row = element('tr', 'fold-row', [cell]);
  row.dataset.loose = key;
  return row;
}

/** The one line under the table: what is not listed until asked for. */
function footerRows(untouched: number, rest: readonly LooseRef[], merged: number, span: number,
  arrangement: Arrangement, actions: OverviewActions): HTMLElement[] {
  const parts: Node[] = [];
  if (untouched) parts.push(foldToggle(untouched, 'untouched:tree', arrangement));
  if (rest.length) parts.push(revealToggle(looseWords(rest.length), 'loose:rest', arrangement, LOOSE_HINT));
  if (merged) parts.push(text('span', `${merged} merged branch${merged === 1 ? '' : 'es'} left to delete`, 'muted merged-count'));
  if (!parts.length) return [];
  const cell = element('td', 'fold', parts);
  cell.colSpan = span;
  const rows: HTMLElement[] = [element('tr', 'fold-row', [cell])];
  if (rest.length && arrangement.collapsed.has('loose:rest')) rows.push(looseRow(rest, 'loose:rest', span, actions));
  return rows;
}

/** Opens a section's untouched clones, which are not drawn until then. */
function foldToggle(count: number, key: string, arrangement: Arrangement): HTMLButtonElement {
  const open = arrangement.collapsed.has(key);
  const words = `${count} untouched clone${count === 1 ? '' : 's'}, can remove`;
  const toggle = button(`${open ? '▾' : '▸'} ${words}`, `${open ? 'Hide' : 'Show'} ${words}`, () => arrangement.toggle(key), 'section-toggle fold-toggle');
  toggle.setAttribute('aria-expanded', String(open));
  toggle.dataset.focusKey = key;
  toggle.title = 'Detached, nothing uncommitted and nothing unpushed: usually left by updating submodules';
  return toggle;
}

function overviewTable(snapshot: Snapshot, collapsed: ReadonlySet<string>, actions: OverviewActions,
  github: GitHubView, arrangement: Arrangement | undefined, hidden: ReadonlySet<string>, order: readonly string[],
  featureView: FeatureView): HTMLElement {
  const openPr = actions.openPullRequest;
  const openRunOf = actions.openRun;
  const compareOf = (repoId: string, checkoutId: string) => (actions.compare ? () => actions.compare?.(repoId, checkoutId) : undefined);
  const openRunsOf = actions.openRuns;
  const showGitHub = github.status !== 'off';
  // Repository first, then the user's order (Open PR paired with Last PR); every header and
  // row cell is sorted by it.
  const paired = pairOpenPr(order);
  const rank = new Map(['repository', ...paired].map((column, index) => [column, index] as const));
  const ranked = (column: string | undefined) => rank.get(column ?? '') ?? Number.MAX_SAFE_INTEGER;
  const all: (readonly [string, string])[] = [...COLUMNS];
  if (showGitHub) all.push(['ci', 'CI'], ['openPr', 'Open PR']);
  all.sort((a, b) => ranked(a[0]) - ranked(b[0]));
  const columns = all.filter(([column]) => !hidden.has(column));
  const visible = new Set(columns.map(([column]) => column));
  // Hidden columns go; the rest follow the order.
  const withGitHub = (cells: HTMLTableCellElement[], checkout: Checkout | undefined, open: OpenPullRequest | undefined,
    run: OpenRun | undefined) => {
    if (showGitHub) cells.push(ciCell(checkout, github, run), openPrCell(checkout, github, open));
    return cells.filter((cell) => !hidden.has(cell.dataset.column ?? ''))
      .sort((a, b) => ranked(a.dataset.column) - ranked(b.dataset.column));
  };
  const table = element('table', 'overview');
  table.setAttribute('aria-label', 'Repositories');
  if (featureView.selected !== null) table.classList.add('feature-focus');
  const head = element('tr');
  for (const [column, label] of columns) {
    const th = text('th', label);
    if (column === 'ci') th.title = `Newest GitHub Actions run of the checkout branch, with or without a pull request${github.at ? `, as of ${clock(github.at)}` : ''}`;
    if (column === 'openPr') {
      th.title = `Open pull request of the checkout branch on GitHub (without one, its newest merged pull request, shown as merged)${github.at ? `, as of ${clock(github.at)}` : ''}`;
    }
    th.setAttribute('scope', 'col');
    th.dataset.column = column;
    if (column === 'status') th.title = STATUS_LEGEND;
    if (column === 'upstream') th.title = 'Ahead/behind the configured upstream of the checkout branch; without one, ⚠ unpushed when no remote contains HEAD';
    if (column === 'base') th.title = 'Ahead/behind the integration base (refs shown per row)';
    if (column === 'pointer') th.title = POINTER_LEGEND;
    if (column === 'pr') th.title = 'Newest pull request merged into this checkout\'s base. This branch\'s own pull request is in Open PR (GitHub, when turned on).';
    wireHeader(th, column, visible, paired, actions.setColumnOrder);
    head.append(th);
  }
  if (movedColumn) {
    // The keyboard move redraws the header: focus the moved column again, once it is in the page.
    const moved = movedColumn;
    movedColumn = null;
    requestAnimationFrame(() => document.querySelector<HTMLElement>(`.overview thead th[data-column="${moved}"]`)?.focus());
  }
  const sections = arrangement
    ? arrange(snapshot, arrangement.groupBy, arrangement.groups, github, arrangement.memberOrder, arrangement.ticketPattern) : null;
  const repositories = treeOrder(snapshot).map(({ repo }) => repo);
  const pattern = arrangement?.ticketPattern ?? DEFAULT_TICKET_PATTERN;
  // Only the features on screen can hold a branch.
  const featureKeys = arrangement?.groupBy === 'feature'
    ? groupByFeature(repositories, currentBranchGroups(), pattern, github).features : [];
  const loose = placeLooseBranches(repositories, featureKeys, currentBranchGroups(), pattern);
  if (sections && arrangement) {
    table.classList.add('grouped');
    const depths = new Map(treeOrder(snapshot).map(({ repo, depth }) => [repo.id, depth]));
    table.append(element('thead', '', [head]));
    sections.forEach((section, index) => {
      const open = !arrangement.collapsed.has(section.key);
      // An empty row group between sections leaves the gap the frames need.
      if (index > 0) {
        const gap = element('tbody', 'section-gap');
        gap.setAttribute('aria-hidden', 'true');
        const cell = element('td');
        cell.colSpan = columns.length;
        gap.append(element('tr', '', [cell]));
        table.append(gap);
      }
      const tbody = element('tbody', `section ${sectionTone(section, index)}`);
      tbody.dataset.section = section.key;
      const heading = element('th', 'section-head');
      heading.colSpan = columns.length;
      heading.setAttribute('scope', 'rowgroup');
      heading.append(sectionToggle(section, arrangement));
      if (section.note) heading.append(text('span', section.note, 'section-note muted'));
      // "Hide worktrees" holds here as in the tree; the heading says what is out of sight.
      const hiddenWorktree = (m: SectionMember) => isLinked(m.checkout) && collapsed.has(m.repo.id);
      const away = section.members.filter(hiddenWorktree).length;
      if (away) heading.append(text('span', `${away} worktree${away === 1 ? '' : 's'} hidden`, 'section-note muted'));
      if (!section.members.length) heading.append(text('span', ' empty', 'muted'));
      const headRow = element('tr', 'section-row', [heading]);
      wireGroup(headRow, heading.querySelector<HTMLElement>('.section-toggle')!, section, sections, arrangement);
      tbody.append(headRow);
      const foldKey = `untouched:${section.key}`;
      const folded = new Set(section.members.filter((m) => m.checkout && folds(m.checkout) && !hiddenWorktree(m)));
      // In the heading: a fold costs no row of its own.
      if (folded.size && open) heading.append(foldToggle(folded.size, foldKey, arrangement));
      const branches = section.key.startsWith('feature:') ? loose.byFeature.get(section.key.slice('feature:'.length)) ?? [] : [];
      const looseKey = `loose:${section.key}`;
      if (branches.length && open) heading.append(revealToggle(`+${looseWords(branches.length)}`, looseKey, arrangement, LOOSE_HINT));
      const unfolded = arrangement.collapsed.has(foldKey);
      const workspace = section.key.startsWith('feature:') ? section.title : undefined;
      for (const member of section.members) {
        const { repo, checkout } = member;
        const open2: OpenPullRequest | undefined = openPr ? (checkoutId, n) => openPr(repo.id, checkoutId, n) : undefined;
        const run: OpenRun | undefined = openRunOf ? (checkoutId, id) => (id === null ? openRunsOf?.(repo.id, checkoutId) : openRunOf(repo.id, checkoutId, id)) : undefined;
        const tr = element('tr');
        tr.dataset.kind = isLinked(checkout) ? 'worktree' : 'repository';
        tr.dataset.search = searchKey([memberName(member), branchName(checkout), ...githubFields(checkout, github)]);
        if (checkout) tr.dataset.vscodeContext = JSON.stringify({ webviewSection: 'checkout', repoId: repo.id, checkoutId: checkout.id });
        tr.hidden = !open || hiddenWorktree(member) || (folded.has(member) && !unfolded);
        const worktree = isLinked(checkout);
        // In a tree section a worktree hangs under its repository's row, when that row is here too.
        const nested = section.tree && worktree && section.members.some((m) => m.repo === repo && m.checkout?.kind === 'main');
        const depth = section.tree ? Math.min((depths.get(repo.id) ?? 0) + (nested ? 1 : 0), 6) : 0;
        const name = element('th', `repo${nested ? ' worktree' : ''} depth-${depth}`);
        if (depth > 0) name.append(element('span', 'twig'));
        name.setAttribute('scope', 'row');
        name.dataset.path = repo.relativePath;
        const base = repo.relativePath === '.' ? 'superproject (root)' : repo.relativePath;
        const openRow = button(worktree && nested ? '' : base, `Open ${worktree ? `${repo.relativePath} ${linkedName(tagged(checkout!))}` : repo.relativePath}`,
          () => actions.openRepository(repo.id, checkout?.id ?? null), 'path link');
        const tag = worktree ? linkedTag(checkout!, workspace) : null;
        if (tag && !nested) openRow.append(text('span', ' · ', 'sr-only'));
        if (tag) openRow.append(tag);
        name.append(openRow);
        if (worktree) name.append(cleanupChip(checkout!));
        // Worktrees share the repository's remote: the main checkout's row carries the link.
        if (checkout && checkout.kind === 'main' && checkout.web && actions.openRepositoryOnHost) {
          name.append(hostLink(checkout.web, repo.relativePath === '.' ? 'superproject' : repo.relativePath, () => actions.openRepositoryOnHost?.(repo.id, checkout.id)));
        }
        tr.append(name, ...withGitHub(checkoutCells(repo, checkout, true, open2, checkout && compareOf(repo.id, checkout.id), true), checkout, open2, run));
        markFeature(tr, checkout, featureView, actions);
        wireMember(tr, name.querySelector<HTMLElement>('.path')!, section, member, arrangement);
        tbody.append(tr);
      }
      if (branches.length && open && arrangement.collapsed.has(looseKey)) tbody.append(looseRow(branches, looseKey, columns.length, actions));
      // The last row on screen closes the block's rounded corners.
      [...tbody.rows].filter((r) => !r.hidden).at(-1)?.classList.add('block-end');
      table.append(tbody);
    });
    const footer = footerRows(0, loose.rest, loose.merged, columns.length, arrangement, actions);
    if (footer.length) table.append(element('tbody', 'footer', footer));
    return table;
  }
  const body = element('tbody');
  let untouched = 0;
  for (const { repo, depth } of treeOrder(snapshot)) {
    const open: OpenPullRequest | undefined = openPr ? (checkoutId, n) => openPr(repo.id, checkoutId, n) : undefined;
    const run: OpenRun | undefined = openRunOf ? (checkoutId, id) => (id === null ? openRunsOf?.(repo.id, checkoutId) : openRunOf(repo.id, checkoutId, id)) : undefined;
    const main = repo.checkouts.find((c) => c.kind === 'main') ?? repo.checkouts[0];
    const worktrees = repo.checkouts.filter((c) => c !== main);
    const tr = element('tr');
    tr.dataset.kind = 'repository';
    tr.dataset.search = searchKey([repo.relativePath === '.' ? 'superproject (root)' : repo.relativePath, branchName(main), ...githubFields(main, github)]);
    // Right-click menu (webview/context in package.json): the host checks these IDs.
    if (main) tr.dataset.vscodeContext = JSON.stringify({ webviewSection: 'checkout', repoId: repo.id, checkoutId: main.id });
    const name = element('th', `repo depth-${Math.min(depth, 6)}`);
    name.setAttribute('scope', 'row');
    name.dataset.path = repo.relativePath;
    if (depth > 0) name.append(element('span', 'twig'));
    const label = repo.relativePath === '.' ? 'superproject (root)' : repo.relativePath;
    name.append(button(label, `Open ${repo.relativePath}`, () => actions.openRepository(repo.id, main?.id ?? null), 'path link'));
    if (main?.web && actions.openRepositoryOnHost) {
      name.append(hostLink(main.web, repo.relativePath === '.' ? 'superproject' : repo.relativePath, () => actions.openRepositoryOnHost?.(repo.id, main.id)));
    }
    if (worktrees.length) {
      const expanded = !collapsed.has(repo.id);
      const toggle = button(expanded ? `▾ ${worktrees.length}` : `▸ ${worktrees.length}`,
        `${expanded ? 'Hide' : 'Show'} worktrees of ${repo.relativePath}`, () => actions.toggleWorktrees(repo.id), 'toggle');
      toggle.setAttribute('aria-expanded', String(expanded));
      name.append(toggle);
    }
    for (const issue of repo.issues) name.append(text('div', `⚠ ${issue.message}`, 'issue'));
    tr.append(name, ...withGitHub(checkoutCells(repo, main, true, open, main && compareOf(repo.id, main.id), true), main, open, run));
    markFeature(tr, main, featureView, actions);
    body.append(tr);
    for (const wt of worktrees) {
      const child = element('tr');
      child.dataset.kind = 'worktree';
      child.dataset.search = searchKey([linkedName(tagged(wt)), branchName(wt), ...githubFields(wt, github)]);
      // Right-click menu (webview/context in package.json): the host checks these IDs.
      child.dataset.vscodeContext = JSON.stringify({ webviewSection: wt.kind === 'clone' ? 'checkout' : 'worktree', repoId: repo.id, checkoutId: wt.id });
      const fold = arrangement !== undefined && folds(wt)
;
      if (fold && !collapsed.has(repo.id)) untouched += 1;
      child.hidden = collapsed.has(repo.id) || (fold && !arrangement.collapsed.has('untouched:tree'));
      const label = element('th', `repo worktree depth-${Math.min(depth + 1, 6)}`);
      label.setAttribute('scope', 'row');
      label.append(element('span', 'twig'));
      const openLinked = button('', `Open ${repo.relativePath} ${linkedName(tagged(wt))}`, () => actions.openRepository(repo.id, wt.id), 'path link');
      openLinked.append(linkedTag(wt)!);
      label.append(openLinked, cleanupChip(wt));
      if (wt.locked) label.append(text('span', ' 🔒 locked', 'muted'));
      if (wt.prunable) label.append(text('span', ' prunable', 'warning'));
      child.append(label, ...withGitHub(checkoutCells(repo, wt, true, open, compareOf(repo.id, wt.id), true), wt, open, run));
      markFeature(child, wt, featureView, actions);
      body.append(child);
    }
  }
  if (arrangement) body.append(...footerRows(untouched, loose.rest, loose.merged, columns.length, arrangement, actions));
  table.append(element('thead', '', [head]), body);
  return table;
}

// ---- column order ------------------------------------------------------------------

/** The built-in order of the movable columns (Repository stays first). */
const DEFAULT_ORDER = ['branch', 'status', 'upstream', 'base', 'pointer', 'ci', 'openPr', 'pr', 'updated'];
/** The column whose header is being dragged, if any. */
let draggedColumn: string | null = null;
/** The column moved with the keyboard, to focus again after the redraw. */
let movedColumn: string | null = null;
/** A column handle is being dragged: a drag that starts there resizes, it does not move the column. */
let resizing = false;

function clearDropMarks(): void {
  for (const node of document.querySelectorAll('.overview thead th.drop-before, .overview thead th.drop-after')) {
    node.classList.remove('drop-before', 'drop-after');
  }
}

/** Drag a header to move its column; Alt+←/→ moves it with the keyboard. Repository stays first. */
function wireHeader(th: HTMLElement, column: string, visible: ReadonlySet<string>, order: readonly string[],
  set: ((columns: string[]) => void) | undefined): void {
  if (!set || column === 'repository') return;
  th.draggable = true;
  th.tabIndex = 0;
  th.classList.add('reorderable');
  th.title = [th.title, 'Drag to move this column; Alt+← or Alt+→ (Option on Mac) moves it with the keyboard'].filter(Boolean).join('. ');
  // Before the column's midpoint: insert before it; after: insert after it.
  const beforeMiddle = (event: MouseEvent) => {
    const box = th.getBoundingClientRect();
    return event.clientX <= box.left + box.width / 2;
  };
  th.addEventListener('dragstart', (event) => {
    if (resizing) { event.preventDefault(); return; }
    draggedColumn = column;
    if (event.dataTransfer) {
      event.dataTransfer.effectAllowed = 'move';
      event.dataTransfer.setData('text/plain', column);
    }
    th.classList.add('dragging');
  });
  th.addEventListener('dragend', () => {
    draggedColumn = null;
    th.classList.remove('dragging');
    clearDropMarks();
  });
  th.addEventListener('dragover', (event) => {
    if (!draggedColumn || draggedColumn === column) return;
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
    clearDropMarks();
    th.classList.add(beforeMiddle(event) ? 'drop-before' : 'drop-after');
  });
  th.addEventListener('dragleave', () => th.classList.remove('drop-before', 'drop-after'));
  th.addEventListener('drop', (event) => {
    event.preventDefault();
    const from = draggedColumn;
    draggedColumn = null;
    clearDropMarks();
    if (!from || from === column) return;
    set(moveColumn(order, from, column, !beforeMiddle(event)));
  });
  th.addEventListener('keydown', (event) => {
    if (event.target !== th || !event.altKey || (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight')) return;
    event.preventDefault();
    const next = stepColumn(order, column, event.key === 'ArrowLeft' ? -1 : 1, visible);
    if (next.join() === order.join()) return;
    movedColumn = column;
    set(next);
  });
}

// ---- column widths ------------------------------------------------------------------

const WIDTH_MIN = 40;
const WIDTH_MAX = 800;
const clampWidth = (w: number) => Math.max(WIDTH_MIN, Math.min(WIDTH_MAX, Math.round(w)));
/** The column whose resize handle had keyboard focus, to focus again after a re-render. */
let focusedHandle: string | null = null;
/** Widths applied here but not yet back from the host (keys pressed in quick succession
 * build on these instead of waiting for the round trip). `null`: fitting the content. */
const pending = new Map<string, number | null>();
/** A drag in progress. It outlives the table: a snapshot redraws the Overview mid-drag,
 * so moves and the release are taken on the window and applied to the current table. */
let drag: { column: string; x: number; width: number; last: number | null; set: (column: string, width: number | null) => void } | null = null;
const liveCells = (column: string) => document.querySelectorAll<HTMLElement>(
  `.overview th[data-column="${column}"], .overview td[data-column="${column}"]`);
function dragMove(event: PointerEvent): void {
  if (!drag) return;
  // The release happened where we could not see it (outside the webview): end here.
  if (!(event.buttons & 1)) { dragEnd(); return; }
  drag.last = clampWidth(drag.width + event.clientX - drag.x);
  for (const cell of liveCells(drag.column)) clip(cell, drag.last);
}
function dragEnd(): void {
  window.removeEventListener('pointermove', dragMove);
  window.removeEventListener('pointerup', dragEnd);
  window.removeEventListener('pointercancel', dragEnd);
  const done = drag;
  drag = null;
  for (const node of document.querySelectorAll('.col-resize.dragging')) node.classList.remove('dragging');
  if (done && done.last !== null) { pending.set(done.column, done.last); done.set(done.column, done.last); }
}

/** A sized cell's content goes in a block of that width: table cells ignore max-width,
 * so this is what lets a column be narrower than its content (ellipsis). */
function clip(cell: HTMLElement, width: number): void {
  let box = cell.querySelector<HTMLElement>(':scope > .cell-clip');
  if (!box) {
    box = element('div', 'cell-clip');
    // The resize handle and a popover stay the cell's own children: the popover is shown by
    // that relation, and clipping the content must not take either with it.
    const keep = new Set<Node>(cell.querySelectorAll(':scope > .col-resize, :scope > .popover'));
    box.append(...[...cell.childNodes].filter((n) => !keep.has(n)));
    cell.prepend(box);
  }
  box.style.setProperty('--sw-col-w', `${width}px`);
  cell.classList.add('sized');
}

/** Widths the user set, and a drag handle on each column header's right edge: drag to
 * resize, double-click (or Delete) to fit the content again, ←/→ to step (Shift: more). */
function sizeColumns(table: HTMLElement, widths: Readonly<Record<string, number>>,
  set?: (column: string, width: number | null) => void): HTMLElement {
  for (const th of table.querySelectorAll<HTMLElement>('th.repo')) th.dataset.column = 'repository';
  const cellsOf = (column: string) => table.querySelectorAll<HTMLElement>(`th[data-column="${column}"], td[data-column="${column}"]`);
  // What the host saved, unless a newer local change is still on its way.
  for (const [column, want] of pending) if ((widths[column] ?? null) === want) pending.delete(column);
  const shown = (column: string) => (pending.has(column) ? pending.get(column)! : widths[column] ?? null);
  for (const column of new Set([...Object.keys(widths), ...pending.keys()])) {
    const width = shown(column);
    if (width !== null) for (const cell of cellsOf(column)) clip(cell, width);
  }
  if (!set) return table;
  for (const th of table.querySelectorAll<HTMLElement>('thead th[data-column]')) {
    const column = th.dataset.column!;
    const label = th.textContent ?? column;
    const handle = element('span', 'col-resize');
    handle.setAttribute('role', 'separator');
    handle.setAttribute('aria-orientation', 'vertical');
    handle.setAttribute('aria-label', `Resize ${label} column`);
    handle.setAttribute('aria-valuemin', String(WIDTH_MIN));
    handle.setAttribute('aria-valuemax', String(WIDTH_MAX));
    if (shown(column) !== null) handle.setAttribute('aria-valuenow', String(shown(column)));
    handle.tabIndex = 0;
    handle.title = `Drag to resize ${label}; double-click to fit the content`;
    // The content width (what a stored width means), from the header cell.
    const contentWidth = () => {
      const style = getComputedStyle(th);
      return th.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
    };
    handle.addEventListener('pointerdown', (event) => {
      event.preventDefault();
      event.stopPropagation();
      resizing = true;
      window.addEventListener('pointerup', () => { resizing = false; }, { once: true });
      drag = { column, x: event.clientX, width: contentWidth(), last: null, set };
      handle.classList.add('dragging');
      window.addEventListener('pointermove', dragMove);
      window.addEventListener('pointerup', dragEnd);
      window.addEventListener('pointercancel', dragEnd);
    });
    // Redrawn mid-drag: keep the width being dragged and the handle's look.
    if (drag?.column === column) {
      handle.classList.add('dragging');
      if (drag.last !== null) for (const cell of cellsOf(column)) clip(cell, drag.last);
    }
    handle.addEventListener('dblclick', () => { pending.set(column, null); set(column, null); });
    handle.addEventListener('keydown', (event) => {
      const step = event.shiftKey ? 64 : 16;
      const from = shown(column) ?? contentWidth();
      let next: number | null | undefined;
      if (event.key === 'ArrowLeft') next = clampWidth(from - step);
      else if (event.key === 'ArrowRight') next = clampWidth(from + step);
      else if (event.key === 'Delete' || event.key === 'Backspace') next = null;
      if (next === undefined) return;
      event.preventDefault();
      focusedHandle = column;
      pending.set(column, next);
      if (next !== null) for (const cell of cellsOf(column)) clip(cell, next);
      handle.setAttribute('aria-valuenow', next === null ? '' : String(next));
      if (next === null) handle.removeAttribute('aria-valuenow');
      set(column, next);
    });
    handle.addEventListener('blur', () => {
      // A redraw removes the handle (Chrome blurs it first, while still attached), and
      // focus then goes to the new one; only a handle still on the page after this turn
      // was really left (a click elsewhere, the webview losing focus).
      // When the whole webview loses focus the handle is blurred too, but focus stays on
      // it (document.activeElement): that is not leaving either.
      queueMicrotask(() => {
        if (focusedHandle === column && handle.isConnected && document.activeElement !== handle) focusedHandle = null;
      });
    });
    th.append(handle);
    // Right after the render inserts the table, before any further key is handled.
    if (focusedHandle === column) queueMicrotask(() => handle.focus({ preventScroll: true }));
  }
  return table;
}
