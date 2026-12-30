// Test-only bridge: a fake acquireVsCodeApi installed before the production bundle.
// It records browser → host messages and answers `ready` with fixture host messages.
import type { HostMessage } from '../../src/protocol';
import type { ActionRun, GitHubView } from '../../src/github';
import { mergeGroups, type RepoGroup } from '../../src/pages/groups';
import { ticketSetting } from '../../src/features';
import { validateAction, type MessageContext } from '../../src/messages';
import { initialViews, presentPages, reducePages, visibleHistoryKeys, type PageAction, type SavedViews } from '../../src/pages/model';
import { demoDetails, demoGithub, demoHistory, demoSnapshot } from './demo';
import { removal, deepHeadEntry, detailsEntry, historyEntry, largeHistoryEntry, largeRepositories, longNames, sharedFeature, THEMES, ticketFeatures, twelveRepositories, withUnrecorded, workingEntry } from './fixtures';

type Posted = { type: string; [key: string]: unknown };
declare global {
  interface Window {
    __posted: Posted[];
    __acquireCount: number;
    __send(message: HostMessage): void;
    __hostNavigate(direction: 1 | -1): void;
    acquireVsCodeApi(): { postMessage(m: unknown): void; getState(): unknown; setState(s: unknown): void };
  }
}

const params = new URLSearchParams(location.search);
const fixture = params.get('fixture') ?? 'twelve-repositories';
const FIXTURES = new Set(['twelve-repositories', 'no-root', 'loading', 'refresh-failed', 'long-names', 'unrecorded', 'large', 'shared-feature', 'tickets', 'demo']);

// Theme and font injection through CSSOM, as VS Code sets them on the document.
const theme = THEMES[params.get('theme') ?? 'dark'] ?? THEMES.dark;
for (const [name, value] of Object.entries(theme)) document.documentElement.style.setProperty(`--vscode-${name}`, value);
// VS Code marks the theme kind on <body>; mirror it once the body exists.
const themeClass = { light: 'vscode-light', dark: 'vscode-dark', hc: 'vscode-high-contrast' }[params.get('theme') ?? 'dark'] ?? 'vscode-dark';
const markTheme = () => document.body?.classList.add(themeClass);
if (document.body) markTheme(); else document.addEventListener('DOMContentLoaded', markTheme);
document.documentElement.style.setProperty('--vscode-font-family', 'system-ui, sans-serif');
document.documentElement.style.setProperty('--vscode-font-size', `${Number(params.get('font') ?? '13')}px`);
document.documentElement.style.setProperty('--vscode-editor-font-family', 'ui-monospace, monospace');

/** How many newer snapshots the page has received (`__advanceSnapshot`): each one moves the generation on. */
let snapshotBump = 0;
function currentSnapshot() {
  const snapshot = baseSnapshot();
  if (snapshot) snapshot.generation += snapshotBump;
  return snapshot;
}
function baseSnapshot() {
  if (fixture === 'demo') return demoSnapshot();
  if (fixture === 'long-names') return longNames();
  if (fixture === 'unrecorded') return withUnrecorded();
  if (fixture === 'shared-feature') return sharedFeature();
  if (fixture === 'large') return largeRepositories();
  if (fixture === 'tickets') {
    const snapshot = ticketFeatures();
    // `mainTicket=1`: services/m02 itself is on a branch of ACME-240.
    if (params.get('mainTicket') === '1') {
      snapshot.repositories.find((r) => r.id === 'services/m02')!.checkouts[0].branch = { state: 'exact', value: 'feat/acme-240-main' };
    }
    return snapshot;
  }
  if (fixture !== 'twelve-repositories' && fixture !== 'refresh-failed') return null;
  const snapshot = twelveRepositories();
  // `partial=1`: the outline sent before the first real read.
  // Its cells are not read yet, as the core sends them.
  if (params.get('partial') === '1') {
    snapshot.partial = true;
    const pending = { state: 'unavailable' as const, reason: 'unsupported' as const, message: 'still reading' };
    for (const c of snapshot.repositories.flatMap((r) => r.checkouts)) {
      Object.assign(c, { headTime: pending, status: pending, upstream: pending, base: pending, mismatch: pending,
        pointerCounts: pending, unpushed: pending, pullRequests: pending, removal: undefined, web: null });
    }
  }
  // `clone=1`: services/m02 also has an independent clone inside a worktree named eval.
  if (params.get('clone') === '1') {
    const repo = snapshot.repositories.find((r) => r.id === 'services/m02')!;
    const worktree = repo.checkouts.find((c) => c.kind === 'worktree')!;
    repo.checkouts.push({ ...worktree, id: 'services/m02#clone/eval', kind: 'clone', label: 'eval' });
  }
  // `loose=1`: branches no worktree holds, one of them named as the `wt` branch of m02 is.
  if (params.get('loose') === '1') {
    const add = (id: string, name: string, merged: boolean) => {
      const repo = snapshot.repositories.find((r) => r.id === id)!;
      // `spike` points at a real commit of the fixture graph.
      const history = historyEntry({ repoId: id, checkoutId: `${id}#main`, mode: 'recent', count: 300, radius: 5 }).history;
      (repo.looseBranches ??= []).push({ name, merged, tip: name === 'spike' ? history?.commits.at(-1)?.oid ?? '' : '' });
    };
    add('services/m01', 'feat/eval', false);
    add('services/m01', 'spike', false);
    add('services/m01', 'done', true);
  }
  // `workspaces=1`: a folder `.worktrees/eval` holding a changed clone of m02 and an untouched one of m03.
  if (params.get('workspaces') === '1') {
    const exact = <T>(value: T) => ({ state: 'exact' as const, value });
    const add = (id: string, modified: number) => {
      const repo = snapshot.repositories.find((r) => r.id === id)!;
      repo.checkouts.push({ ...repo.checkouts[0], id: `${id}#clone/eval`, kind: 'clone', label: 'eval',
        path: `/fixture/./.worktrees/eval/${id}`, locked: false, removal: removal(),
        branch: { state: 'unavailable', reason: 'detached', message: 'HEAD is detached' },
        status: exact({ staged: 0, modified, untracked: 0, conflicts: 0 }),
        base: exact({ ahead: 0, behind: 0, ref: 'refs/remotes/origin/develop', oid: repo.checkouts[0].head.state === 'exact' ? repo.checkouts[0].head.value : '' }),
        unpushed: exact({ warning: false, count: 0, recent: [], more: 0 }) });
    };
    add('services/m02', 2);
    add('services/m03', 0);
  }
  return snapshot;
}
// `?state=<json>`: the webview state VS Code would hand back after a reload.
let viewState: unknown = params.get('state') ? JSON.parse(params.get('state')!) : undefined;
(window as unknown as { __viewState(): unknown }).__viewState = () => viewState;
window.__posted = [];
window.__acquireCount = 0;
window.__send = (message) => window.dispatchEvent(new MessageEvent('message', { data: message }));

// The harness plays the host using the production page reducer.
let views: SavedViews = initialViews();
if (new URLSearchParams(location.search).get('pages') === 'custom') {
  const sections = { status: true, graph: true, pointer: true };
  const add = (id: string, page: Omit<SavedViews['pages'][number], 'id'>) => {
    views = reducePages(views, { type: 'addPage', page, id }, { snapshot: twelveRepositories() });
  };
  add('page:backend', { name: 'Backend', layout: 'wall', sections, mode: 'recent', recentCount: 10, pointerRadius: 5, pinned: false,
    sources: [{ repo: 'services/m01', worktree: null }, { repo: 'services/m02', worktree: 'wt' }, { repo: 'tools/m99', worktree: null }] });
  add('page:api', { name: 'API', layout: 'repository', sections, mode: 'recent', recentCount: 20, pointerRadius: 5, pinned: false,
    sources: [{ repo: 'services/m04', worktree: null }] });
  add('page:group', { name: 'Service group', layout: 'wall', sections, mode: 'recent', recentCount: 10, pointerRadius: 5, pinned: false,
    sources: [{ repo: '@service', worktree: null }] });
  add('page:status', { name: 'Status only', layout: 'repository', mode: 'recent', recentCount: 20, pointerRadius: 5, pinned: false,
    sections: { status: true, graph: false, pointer: false }, sources: [{ repo: 'services/m04', worktree: null }] });
  views = reducePages(views, { type: 'select', pageId: 'overview' }, { snapshot: twelveRepositories() });
}
// `?groups=1`: groups as the superwatch.repoGroups setting would give them.
const settingsGroups: RepoGroup[] = params.get('groups') === '1' ? [
  { name: 'service', members: ['services/m01', 'm04', 'services/m02#wt', '@core'], source: 'settings' },
  { name: 'core', members: ['tools/m07', 'nope'], source: 'settings' },
] : [];
const pageContext = () => ({ snapshot: currentSnapshot(), groups: mergeGroups(views.groups, settingsGroups) });
const historyDelay = Number(new URLSearchParams(location.search).get('historyDelay') ?? '0');
// `hostQueue=1`: host messages arrive asynchronously, behind whatever the webview has queued
// (as they do from the real extension host), instead of synchronously in the same task.
const hostQueue = params.get('hostQueue') === '1';
const deliver = (message: HostMessage) => (hostQueue ? setTimeout(() => window.__send(message), 0) : window.__send(message));
const headRow = params.has('headRow') ? Number(params.get('headRow')) : null;
// `rows=N`: how long the `headRow` history is.
const deepRows = Number(params.get('rows') ?? '300');
function sendHistories() {
  const keys = visibleHistoryKeys(views, pageContext());
  const entryFor = (key: (typeof keys)[number]) => (fixture === 'demo' ? demoHistory(key) : headRow !== null ? deepHeadEntry(key, headRow, false, deepRows) : fixture === 'large' ? largeHistoryEntry(key) : historyEntry(key));
  // The host batches the histories of one frame into one message (as the real panel does).
  if (hostQueue) {
    setTimeout(() => deliver({ version: 1, type: 'histories', entries: keys.map(entryFor) }), historyDelay);
    return;
  }
  for (const key of keys) setTimeout(() => window.__send({ version: 1, type: 'history', entry: entryFor(key) }), historyDelay);
}
function applyPage(action: PageAction) {
  views = reducePages(views, action, pageContext());
  deliver({ version: 1, type: 'pagesChanged', pages: presentPages(views, pageContext()) });
  sendHistories();
}
/** A newer snapshot with the same repositories (a periodic refresh): the generation moves on, the
 * histories do not change, so their slots keep the older generation (as on the real host). */
(window as unknown as { __advanceSnapshot(): void }).__advanceSnapshot = () => {
  snapshotBump += 1;
  const message = initial();
  if (message.type === 'initialState') window.__send({ version: 1, type: 'snapshot', summary: message.summary, snapshot: message.snapshot });
};
/** Re-send the snapshot (a data refresh) to check that selection and focus survive. */
(window as unknown as { __refresh(): void }).__refresh = () => {
  const message = initial();
  if (message.type === 'initialState') {
    window.__send({ version: 1, type: 'snapshot', summary: message.summary, snapshot: message.snapshot });
    sendHistories();
  }
};
window.__hostNavigate = (direction) => applyPage({ type: 'navigate', direction });
/** What a host picker would apply (attention rules, columns, order). */
(window as unknown as { __apply(action: PageAction): void }).__apply = (action) => applyPage(action);

function toPageAction(message: Posted): PageAction | null {
  switch (message.type) {
    case 'selectPage': return { type: 'select', pageId: message.pageId as string };
    case 'openRepository': return { type: 'openDetail', checkoutId: message.checkoutId as string };
    case 'closePage': return { type: 'close', pageId: message.pageId as string };
    case 'pinPage': return { type: 'pin', pageId: message.pageId as string, pinned: message.pinned as boolean };
    case 'reorderPage': return { type: 'reorder', pageId: message.pageId as string, index: message.index as number };
    case 'setGraphMode': return { type: 'setMode', pageId: message.pageId as string, mode: message.mode as 'recent' | 'pointer' };
    case 'setCount': return { type: 'setCount', pageId: message.pageId as string, count: message.count as number };
    case 'saveScroll': return { type: 'setScroll', pageId: message.pageId as string, top: message.top as number };
    case 'orderGroups': return { type: 'orderGroups', names: message.names as string[] };
    case 'orderMembers': return { type: 'orderMembers', section: message.section as string, ids: message.ids as string[] };
    case 'setColumnWidth': return { type: 'setColumnWidth', column: message.column as string, width: message.width as number | null };
    case 'setColumnOrder': return { type: 'setColumnOrder', columns: message.columns as string[] };
    case 'setDateMode': return { type: 'setDateMode', pageId: message.pageId as string, dateMode: message.dateMode as 'author' | 'commit' | 'age' };
    case 'setGroupBy': return { type: 'setGroupBy', pageId: message.pageId as string, groupBy: message.groupBy as 'tree' | 'groups' | 'attention' | 'feature' | 'workspace' };
    case 'setWallLayout': return { type: 'setWallLayout', pageId: message.pageId as string, columns: message.columns as number, height: message.height as 'small' | 'medium' | 'large' };
    default: return null;
  }
}

/** A GitHub pull request view for `?github=ready|signedOut|error|loading`. */
function githubView(kind: string | null): GitHubView | null {
  const at = '2026-11-17T01:00:00.000Z';
  const byCheckout: GitHubView['byCheckout'] = {
    'services/m04#main': { number: 91, title: 'Lexer <b>rewrite</b>', draft: true, checks: 'failure', review: 'changesRequested',
      runs: { passed: 4, running: 1, failed: 2, total: 7, counted: 7 } },
    'services/m01#main': { number: 7, title: 'Docs', draft: false, checks: 'success', review: 'approved',
      runs: { passed: 5, running: 0, failed: 0, total: 5, counted: 5 } },
    'services/m02#main': null,
    // Asked like every checkout: no open pull request, but a merged one (below).
    'services/m03#main': null,
  };
  const merged: GitHubView['merged'] = {
    'services/m03#main': { number: 88, title: 'Old <b>try</b>', mergedAt: at },
    ...(fixture === 'tickets' ? { 'services/m03#worktree/m03-acme-240': { number: 45, title: 'Rules', mergedAt: at },
      'tools/m07#worktree/m07-cleanup': { number: 54, title: 'Cleanup', mergedAt: at } } : {}),
  };
  const skipped = { 'services/m05#main': 'no hosted remote', 'services/m06#main': 'HEAD is not on a branch' };
  // Workflow runs, newest first, created relative to now so their ages are stable.
  // (Thirty seconds more than asked, so "2h" stays 2h while the test runs.)
  const hoursAgo = (hours: number) => new Date(Date.now() - hours * 3_600_000 - 30_000).toISOString();
  const run = (id: number, workflow: string, state: ActionRun['state'], result: string, event: string, hours: number): ActionRun =>
    ({ id, workflow, state, result, event, at: hoursAgo(hours), url: `https://github.com/example/m04/actions/runs/${id}` });
  const actions: GitHubView['actions'] = {
    'services/m04#main': { branch: 'feature', error: null, runs: [
      run(9005, 'CI <b>build</b>', 'failure', 'failure', 'pull_request', 2), run(9004, 'Lint', 'success', 'success', 'pull_request', 2),
      run(9003, 'CI <b>build</b>', 'success', 'success', 'push', 30), run(9002, 'Deploy preview', 'pending', 'in_progress', 'workflow_dispatch', 31),
      run(9001, 'Nightly', 'neutral', 'skipped', 'schedule', 80)] },
    'services/m01#main': { branch: 'develop', error: null, runs: [run(8001, 'CI', 'success', 'success', 'push', 0.2)] },
    // A branch that was pushed but never ran a workflow, and one whose Actions cannot be read.
    'services/m02#main': { branch: 'develop', error: null, runs: [] },
    'services/m03#main': { branch: 'develop', error: 'GitHub Actions is not available for this repository', runs: [] },
  };
  switch (kind) {
    case 'ready': return { status: 'ready', at, error: null, byCheckout, merged, actions, skipped };
    case 'error': return { status: 'error', at, error: 'GitHub answered HTTP 502', byCheckout, merged, actions, skipped };
    case 'signedOut': return { status: 'signedOut', at: null, error: null, byCheckout: {}, merged: {}, actions: {}, skipped };
    case 'loading': return { status: 'loading', at: null, error: null, byCheckout: {}, merged: {}, actions: {}, skipped: {} };
    default: return null;
  }
}

function initial(): HostMessage {
  const summary = {
    root: fixture === 'no-root' ? null : fixture === 'demo' ? '/demo/harbor' : '/work/superproject',
    revision: 'HEAD',
    lastSuccess: fixture === 'loading' || fixture === 'no-root' ? null : fixture === 'demo' ? new Date().toISOString() : '2026-11-17T01:00:00.000Z',
    lastError: fixture === 'refresh-failed' ? { message: 'disk went away', at: '2026-11-17T01:00:10.000Z' } : null,
    focused: true,
    branches: { integration: ['develop'], main: params.get('main')?.split(',') ?? ['main'] },
    tickets: ticketSetting(params.get('tickets') ?? undefined),
  };
  const snapshot = currentSnapshot();
  return { version: 1, type: 'initialState', trusted: true, summary, snapshot, pages: presentPages(views, pageContext()), view: null };
}

/** The registry the panel validates webview messages against (`extension.ts` messageContext, from the controller's page order). */
function hostContext(): MessageContext {
  const snapshot = currentSnapshot();
  return {
    generation: snapshot?.generation ?? -1,
    pages: new Set(views.order),
    customPages: new Set(views.pages.map((p) => p.id)),
    checkouts: new Map((snapshot?.repositories ?? []).map((r) => [r.id, new Set(r.checkouts.map((c) => c.id))])),
  };
}

let compareSelected: { repoId: string; oid: string } | null = null;

window.acquireVsCodeApi = () => {
  window.__acquireCount += 1;
  return {
    postMessage(message: unknown) {
      window.__posted.push(message as Posted);
      if ((message as Posted).type === 'ready' && FIXTURES.has(fixture)) {
        setTimeout(() => window.__send(initial()), 0);
        const github = fixture === 'demo' ? demoGithub() : githubView(params.get('github'));
        if (github) setTimeout(() => window.__send({ version: 1, type: 'pullRequests', view: github }), 0);
      }
      const posted = message as Posted;
      // Like the panel: a message the host would drop (invalid or stale) gets no reply.
      if ((posted.type === 'requestLoadMore' || posted.type === 'compareClick' || posted.type === 'openRun' || posted.type === 'openRuns') && validateAction(posted, hostContext()).kind !== 'action') return;
      if (posted.type === 'compareClick') {
        // Like the host: with nothing selected the commit becomes the selected one; the same commit clears it.
        // A different commit would open the comparison (recorded, nothing to draw here).
        if (!compareSelected) compareSelected = { repoId: posted.repoId as string, oid: posted.oid as string };
        else if (compareSelected.oid === posted.oid) compareSelected = null;
        else window.__posted.push({ type: 'harness:comparison', base: compareSelected.oid, oid: posted.oid } as Posted);
        setTimeout(() => window.__send({ version: 1, type: 'compareBase', repoId: compareSelected?.repoId ?? null, oid: compareSelected?.oid ?? null }), 0);
      }
      if (posted.type === 'requestLoadMore') {
        // Like the host: the same key, a longer prefix of the history.
        const key = visibleHistoryKeys(views, pageContext())
          .find((k) => k.repoId === posted.repoId && k.checkoutId === posted.checkoutId && k.mode === 'recent');
        if (key) setTimeout(() => window.__send({ version: 1, type: 'history', entry: headRow !== null ? deepHeadEntry(key, headRow, true, deepRows) : historyEntry(key, true) }), historyDelay);
      }
      if (posted.type === 'requestWorkingChanges') {
        const key = { repoId: posted.repoId as string, checkoutId: posted.checkoutId as string, generation: posted.generation as number };
        setTimeout(() => window.__send({ version: 1, type: 'workingChanges', entry: workingEntry(key) }), historyDelay);
      }
      if (posted.type === 'requestCommitDetails') {
        const key = { repoId: posted.repoId as string, checkoutId: posted.checkoutId as string, oid: posted.oid as string };
        setTimeout(() => window.__send({ version: 1, type: 'commitDetails', entry: fixture === 'demo' ? demoDetails(key) : detailsEntry(key) }), historyDelay);
      }
      const action = toPageAction(message as Posted);
      if (action) setTimeout(() => applyPage(action), 0);
    },
    getState: () => viewState,
    setState: (state: unknown) => { viewState = state; },
  };
};
