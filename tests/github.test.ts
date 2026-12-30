import { expect, test } from 'bun:test';
import type { Snapshot } from '../src/backend/contracts';
import { buildQuery, checkChips, MIN_INTERVAL_MS, OFF, parseResponse, parseRuns, PullRequestWatcher, reviewChip, runLink, runsLink, runsUrl, RUNS_PER_BRANCH, targets, type GitHubView } from '../src/github';
import { twelveRepositories } from './ui/fixtures';

const snapshot = (): Snapshot => twelveRepositories();

test('only branch checkouts on github.com are asked about; the rest say why', () => {
  const { targets: list, skipped } = targets(snapshot());
  expect(list.find((t) => t.checkoutId === 'services/m04#main')).toEqual({ checkoutId: 'services/m04#main', owner: 'example', name: 'm04', branch: 'feature' });
  expect(skipped['services/m05#main']).toBe('no hosted remote');
  expect(skipped['services/m06#main']).toBe('HEAD is not on a branch');
  const enterprise = snapshot();
  enterprise.repositories[1].checkouts[0].web = { host: 'ghe.example.com', owner: 'o', name: 'n' };
  expect(targets(enterprise).skipped['services/m01#main']).toBe('ghe.example.com is not github.com');
});

test('values travel as variables, never inside the query text', () => {
  const hostile = 'x") { viewer { login } } #';
  const { query, variables } = buildQuery([{ checkoutId: 'a', owner: 'o', name: 'n', branch: hostile }]);
  expect(query).not.toContain(hostile);
  expect(variables).toEqual({ o0: 'o', n0: 'n', b0: hostile });
  expect(query).toStartWith('query($o0: String!, $n0: String!, $b0: String!) { r0: repository(owner: $o0, name: $n0)');
  expect(query).not.toMatch(/mutation/);
});

const list = [
  { checkoutId: 'a', owner: 'o', name: 'a', branch: 'feature' },
  { checkoutId: 'b', owner: 'o', name: 'b', branch: 'develop' },
  { checkoutId: 'c', owner: 'o', name: 'gone', branch: 'main' },
];
const answer = {
  data: {
    r0: { pullRequests: { nodes: [{ number: 12, title: 'Add <b>x</b>', isDraft: true, reviewDecision: 'APPROVED',
      commits: { nodes: [{ commit: { statusCheckRollup: { state: 'FAILURE' } } }] } }] } },
    r1: { pullRequests: { nodes: [] } },
    r2: null,
  },
  errors: [{ path: ['r2'], message: "Could not resolve to a Repository with the name 'o/gone'." }],
};

test('answers map to checkouts; an invisible repository is skipped with GitHub\'s words', () => {
  expect(parseResponse(answer, list)).toEqual({
    byCheckout: { a: { number: 12, title: 'Add <b>x</b>', draft: true, checks: 'failure', review: 'approved', runs: null }, b: null },
    merged: { a: null, b: null },
    skipped: { c: "Could not resolve to a Repository with the name 'o/gone'." },
  });
  expect(() => parseResponse({ data: { r0: { pullRequests: { nodes: [{ number: -1 }] } } } }, list)).toThrow();
  expect(() => parseResponse({ errors: [{ message: 'Bad credentials' }] }, list)).toThrow('Bad credentials');
  expect(() => parseResponse('nope', list)).toThrow();
});

/** A pull request whose latest commit has these checks, as GitHub's rollup returns them. */
const withContexts = (totalCount: number, nodes: unknown[]) => ({
  data: { r0: { pullRequests: { nodes: [{ number: 3, title: 't', isDraft: false, reviewDecision: null,
    commits: { nodes: [{ commit: { statusCheckRollup: { state: 'PENDING', contexts: { totalCount, nodes } } } }] } }] } } },
});
const run = (status: string, conclusion: string | null = null) => ({ __typename: 'CheckRun', status, conclusion });
const status = (state: string) => ({ __typename: 'StatusContext', state });

test('per-check progress: check runs and commit statuses are counted into passed, running and failed', () => {
  const json = withContexts(9, [run('COMPLETED', 'SUCCESS'), run('COMPLETED', 'NEUTRAL'), run('COMPLETED', 'SKIPPED'),
    run('IN_PROGRESS'), run('QUEUED'), run('COMPLETED', 'FAILURE'), run('COMPLETED', 'TIMED_OUT'), status('SUCCESS'), status('PENDING')]);
  const runs = parseResponse(json, [list[0]]).byCheckout.a?.runs;
  expect(runs).toEqual({ passed: 4, running: 3, failed: 2, total: 9, counted: 9 });
});

test('a check with an unknown state is left out of the counts but still in the total', () => {
  const runs = parseResponse(withContexts(2, [run('COMPLETED', 'WHATEVER'), status('SUCCESS')]), [list[0]]).byCheckout.a?.runs;
  expect(runs).toEqual({ passed: 1, running: 0, failed: 0, total: 2, counted: 2 });
});

test('no checks at all means no progress to show', () => {
  expect(parseResponse(withContexts(0, []), [list[0]]).byCheckout.a?.runs).toBeNull();
});

test('more checks than were read is visible in the count', () => {
  const runs = parseResponse(withContexts(250, [run('COMPLETED', 'SUCCESS')]), [list[0]]).byCheckout.a?.runs;
  expect(runs).toEqual({ passed: 1, running: 0, failed: 0, total: 250, counted: 1 });
  expect(checkChips(runs!)).toEqual([
    { tone: 'ok', glyph: '✓', label: '1 passed' },
    { tone: 'muted', glyph: '', label: 'first 1 of 250 read' },
  ]);
});

const label = (chips: { label: string }[]) => chips.map((c) => c.label);
test('the popover chips: one per non-zero count, then the total', () => {
  expect(checkChips({ passed: 3, running: 1, failed: 2, total: 6, counted: 6 })).toEqual([
    { tone: 'ok', glyph: '✓', label: '3 passed' },
    { tone: 'pending', glyph: '●', label: '1 running' },
    { tone: 'error', glyph: '✗', label: '2 failed' },
    { tone: 'muted', glyph: '', label: '6 total' },
  ]);
  expect(label(checkChips({ passed: 4, running: 0, failed: 0, total: 4, counted: 4 }))).toEqual(['4 passed', '4 total']);
  // A single check needs no total.
  expect(label(checkChips({ passed: 0, running: 0, failed: 1, total: 1, counted: 1 }))).toEqual(['1 failed']);
  // Only unknown results: the total is all there is to say.
  expect(label(checkChips({ passed: 0, running: 0, failed: 0, total: 5, counted: 5 }))).toEqual(['5 checks']);
});

test('the review chip says what the decision is, or that there is none', () => {
  expect(reviewChip('approved')).toEqual({ tone: 'ok', glyph: '✓', label: 'approved' });
  expect(reviewChip('changesRequested')).toEqual({ tone: 'error', glyph: '✗', label: 'changes requested' });
  expect(reviewChip('reviewRequired')).toEqual({ tone: 'pending', glyph: '●', label: 'review required' });
  expect(reviewChip(null)).toEqual({ tone: 'muted', glyph: '', label: 'no review' });
});

test('the query asks for each check\'s status, conclusion and total, and stays balanced', () => {
  const { query } = buildQuery([list[0]]);
  expect(query).toContain('contexts(first: 100) { totalCount nodes { __typename ... on CheckRun { status conclusion } ... on StatusContext { state } }');
  let depth = 0;
  for (const ch of query) depth += ch === '{' ? 1 : ch === '}' ? -1 : 0;
  expect(depth).toBe(0);
});

function harness(options: { enabled?: boolean; token?: string | null; status?: number } = {}) {
  let now = 1_000_000;
  const views: GitHubView[] = [];
  const posts: { body: string; token: string }[] = [];
  const tokens: boolean[] = [];
  const state = { enabled: options.enabled ?? true, token: options.token === undefined ? 'tok' : options.token };
  const watcher = new PullRequestWatcher({
    enabled: () => state.enabled,
    token: async (interactive) => { tokens.push(interactive); return state.token; },
    post: async (body, token) => { posts.push({ body, token }); return { status: options.status ?? 200, json: { data: {} } }; },
    now: () => now,
    render: (view) => views.push(view),
  });
  return { watcher, views, posts, tokens, state, advance: (ms: number) => { now += ms; } };
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

test('off by default sends nothing and never asks for a token', async () => {
  const h = harness({ enabled: false });
  h.watcher.update(snapshot(), true, true);
  await settle();
  expect(h.posts).toHaveLength(0);
  expect(h.tokens).toHaveLength(0);
  expect(h.watcher.current).toEqual(OFF);
});

test('automatic checks are throttled; a manual refresh checks at once; blur checks nothing', async () => {
  const h = harness();
  h.watcher.update(snapshot(), true);
  await settle();
  expect(h.posts).toHaveLength(1);
  expect(h.posts[0].token).toBe('tok');
  // `{ data: {} }` names no repository: each checkout is skipped as not visible.
  expect(h.watcher.current.status).toBe('ready');
  expect(h.watcher.current.skipped['services/m01#main']).toBe('example/m01 is not visible on GitHub');
  h.advance(10_000);
  h.watcher.update(snapshot(), true);
  await settle();
  expect(h.posts).toHaveLength(1);
  h.watcher.update(snapshot(), true, true);
  await settle();
  expect(h.posts).toHaveLength(2);
  h.advance(MIN_INTERVAL_MS);
  h.watcher.update(snapshot(), false);
  await settle();
  expect(h.posts).toHaveLength(2);
  h.watcher.update(snapshot(), true);
  await settle();
  expect(h.posts).toHaveLength(3);
});

test('without a session it shows signed out and asks interactively only on sign-in', async () => {
  const h = harness({ token: null });
  h.watcher.update(snapshot(), true);
  await settle();
  expect(h.watcher.current.status).toBe('signedOut');
  expect(h.tokens).toEqual([false]);
  expect(h.posts).toHaveLength(0);
  h.state.token = 'tok';
  await h.watcher.signIn(snapshot());
  expect(h.tokens).toEqual([false, true]);
  expect(h.posts).toHaveLength(1);
});

test('a refused token is signed out; turning the setting off clears everything', async () => {
  const h = harness({ status: 401 });
  h.watcher.update(snapshot(), true);
  await settle();
  expect(h.watcher.current.status).toBe('signedOut');
  h.state.enabled = false;
  h.watcher.update(snapshot(), true);
  expect(h.watcher.current).toEqual(OFF);
});

test('the query also asks for the newest pull request merged from each branch, in the same request', () => {
  const { query, variables } = buildQuery([{ checkoutId: 'a', owner: 'o', name: 'r', branch: 'feat/x' }]);
  expect(query).toContain('merged: pullRequests(headRefName: $b0, states: MERGED, first: 1');
  expect(query).toContain('pullRequests(headRefName: $b0, states: OPEN, first: 1');
  expect(variables).toEqual({ o0: 'o', n0: 'r', b0: 'feat/x' });
});

test('a merged pull request is read per checkout; none when GitHub lists none', () => {
  const list = [{ checkoutId: 'a', owner: 'o', name: 'r', branch: 'feat/x' }, { checkoutId: 'b', owner: 'o', name: 'r', branch: 'feat/y' }];
  const json = {
    data: {
      r0: { merged: { nodes: [{ number: 40, title: 'Old <b>try</b>', mergedAt: '2026-12-01T10:00:00Z' }] }, pullRequests: { nodes: [] } },
      r1: { merged: { nodes: [] }, pullRequests: { nodes: [] } },
    },
  };
  const answer = parseResponse(json, list);
  expect(answer.merged).toEqual({ a: { number: 40, title: 'Old <b>try</b>', mergedAt: '2026-12-01T10:00:00Z' }, b: null });
  expect(answer.byCheckout).toEqual({ a: null, b: null });
});

test('a malformed merged pull request is refused like a malformed open one', () => {
  const list = [{ checkoutId: 'a', owner: 'o', name: 'r', branch: 'feat/x' }];
  expect(() => parseResponse({ data: { r0: { merged: { nodes: [{ number: 0 }] }, pullRequests: { nodes: [] } } } }, list))
    .toThrow('unexpected merged pull request shape');
});

// ---- GitHub Actions runs -----------------------------------------------------------

const rawRun = (id: number, over: Record<string, unknown> = {}) => ({
  id, name: 'CI', display_title: 'fix: x', event: 'push', status: 'completed', conclusion: 'success',
  created_at: '2026-12-15T01:00:00Z', html_url: `https://github.com/o/a/actions/runs/${id}`, ...over,
});

test('the runs URL encodes the repository and the branch, and asks for a few runs', () => {
  const url = new URL(runsUrl({ owner: 'o', name: 'a', branch: 'feature/x y&per_page=100#z' }));
  expect(url.origin + url.pathname).toBe('https://api.github.com/repos/o/a/actions/runs');
  expect(url.searchParams.get('branch')).toBe('feature/x y&per_page=100#z');
  expect(url.searchParams.get('per_page')).toBe(String(RUNS_PER_BRANCH));
  expect(runsUrl({ owner: 'o/../x', name: 'a?b', branch: 'm' })).toContain('/repos/o%2F..%2Fx/a%3Fb/actions/runs?');
});

test('runs: status and conclusion become passed, failed, running or skipped', () => {
  const runs = parseRuns({ workflow_runs: [
    rawRun(1), rawRun(2, { conclusion: 'failure' }), rawRun(3, { conclusion: 'cancelled' }), rawRun(4, { conclusion: 'timed_out' }),
    rawRun(5, { status: 'in_progress', conclusion: null }),
  ] });
  expect(runs.map((r) => [r.id, r.state, r.result])).toEqual([[1, 'success', 'success'], [2, 'failure', 'failure'],
    [3, 'failure', 'cancelled'], [4, 'failure', 'timed_out'], [5, 'pending', 'in_progress']]);
  expect(parseRuns({ workflow_runs: [rawRun(6, { conclusion: 'skipped' }), rawRun(7, { status: 'queued', conclusion: null })] })
    .map((r) => r.state)).toEqual(['neutral', 'pending']);
});

test('runs: at most five, a run whose page is not on github.com is left out, a malformed answer throws', () => {
  const many = parseRuns({ workflow_runs: Array.from({ length: 9 }, (_, i) => rawRun(i + 1)) });
  expect(many.map((r) => r.id)).toEqual([1, 2, 3, 4, 5]);
  const hostile = parseRuns({ workflow_runs: [rawRun(1, { html_url: 'https://evil.example/o/a/actions/runs/1' }),
    rawRun(2, { html_url: 'https://github.com.evil.example/o/a/actions/runs/2' }), rawRun(3, { html_url: 'javascript:alert(1)' }), rawRun(4)] });
  expect(hostile.map((r) => r.id)).toEqual([4]);
  expect(parseRuns({ workflow_runs: [] })).toEqual([]);
  for (const bad of [null, [], {}, { workflow_runs: {} }, { workflow_runs: [null] }, { workflow_runs: [rawRun(0)] },
    { workflow_runs: [rawRun(1, { created_at: 'yesterday' })] }, { workflow_runs: [rawRun(1, { event: 5 })] }]) {
    expect(() => parseRuns(bad)).toThrow();
  }
});

test('runs: the workflow name falls back to the title and is kept as text, bounded', () => {
  const [a, b] = parseRuns({ workflow_runs: [rawRun(1, { name: null }), rawRun(2, { name: '<b>x</b>'.repeat(100) })] });
  expect(a.workflow).toBe('fix: x');
  expect(b.workflow.length).toBe(200);
});

test('a run opens only when the host read it for that checkout', () => {
  const run = parseRuns({ workflow_runs: [rawRun(7)] });
  const view: GitHubView = { ...OFF, status: 'ready', actions: { a: { branch: 'b', error: null, runs: run } } };
  expect(runLink(view, 'a', 7)).toBe('https://github.com/o/a/actions/runs/7');
  expect(runLink(view, 'a', 8)).toBeNull();
  expect(runLink(view, 'z', 7)).toBeNull();
  expect(runLink(OFF, 'a', 7)).toBeNull();
});

type Got = { url: string; etag: string | null; token: string };
/** A watcher whose GraphQL answer names every repository (no pull requests) and whose REST answers come from `rest`. */
function runsHarness(rest: (url: string, etag: string | null) => { status: number; etag?: string | null; json?: unknown }) {
  let now = 1_000_000;
  const gets: Got[] = [];
  const views: GitHubView[] = [];
  const watcher = new PullRequestWatcher({
    enabled: () => true,
    token: async () => 'tok',
    post: async () => ({ status: 200, json: { data: Object.fromEntries(Array.from({ length: 100 }, (_, i) =>
      [`r${i}`, { merged: { nodes: [] }, pullRequests: { nodes: [] } }])) } }),
    get: async (url, token, etag) => {
      gets.push({ url, etag, token });
      const answer = rest(url, etag);
      return { status: answer.status, etag: answer.etag ?? null, json: answer.json ?? null };
    },
    now: () => now,
    render: (view) => views.push(view),
  });
  return { watcher, gets, views, advance: (ms: number) => { now += ms; } };
}
const okRuns = (id: number) => ({ status: 200, etag: `W/"${id}"`, json: { workflow_runs: [rawRun(id)] } });

test('runs are read once per repository and branch, after the pull requests are shown', async () => {
  const h = runsHarness((url) => okRuns(url.includes('/m04/') ? 4 : 1));
  h.watcher.update(snapshot(), true);
  await settle();
  await settle();
  const urls = h.gets.map((g) => g.url);
  expect(new Set(urls).size).toBe(urls.length);
  expect(urls).toContain(runsUrl({ owner: 'example', name: 'm04', branch: 'feature' }));
  expect(h.gets.every((g) => g.token === 'tok' && g.etag === null)).toBe(true);
  // The pull requests render first (no runs yet), then the runs.
  const withRuns = h.views.findIndex((v) => Object.keys(v.actions).length > 0);
  const ready = h.views.findIndex((v) => v.status === 'ready');
  expect(ready).toBeGreaterThanOrEqual(0);
  expect(withRuns).toBeGreaterThan(ready);
  expect(h.watcher.current.actions['services/m04#main']).toMatchObject({ branch: 'feature', error: null, runs: [{ id: 4 }] });
});

test('checkouts on the same repository and branch (a worktree) share one runs request', async () => {
  const shared = snapshot();
  const worktree = shared.repositories[2].checkouts[1];
  worktree.branch = { state: 'exact', value: 'develop' };
  expect(worktree.web).toBeTruthy();
  const h = runsHarness(() => okRuns(2));
  h.watcher.update(shared, true);
  await settle();
  await settle();
  const url = runsUrl({ owner: shared.repositories[2].checkouts[0].web!.owner, name: shared.repositories[2].checkouts[0].web!.name, branch: 'develop' });
  expect(h.gets.filter((g) => g.url === url)).toHaveLength(1);
  expect(h.watcher.current.actions['services/m02#worktree/wt']?.runs.map((r) => r.id)).toEqual([2]);
  expect(h.watcher.current.actions['services/m02#main']?.runs.map((r) => r.id)).toEqual([2]);
});

test('the next check sends the ETag, and a 304 keeps the runs without being counted as new data', async () => {
  const h = runsHarness((url, etag) => (etag ? { status: 304 } : okRuns(url.includes('/m04/') ? 4 : 1)));
  h.watcher.update(snapshot(), true);
  await settle();
  await settle();
  const first = h.gets.length;
  expect(first).toBeGreaterThan(0);
  h.advance(MIN_INTERVAL_MS);
  h.watcher.update(snapshot(), true);
  await settle();
  await settle();
  const second = h.gets.slice(first);
  expect(second).toHaveLength(first);
  expect(second.every((g) => g.etag !== null)).toBe(true);
  expect(h.watcher.runsNotModified).toBe(first);
  expect(h.watcher.current.actions['services/m04#main'].runs.map((r) => r.id)).toEqual([4]);
  expect(h.watcher.current.actions['services/m04#main'].error).toBeNull();
});

test('a repository whose runs fail keeps its last good runs and says why; the others are unaffected', async () => {
  let failing = false;
  const h = runsHarness((url) => (failing && url.includes('/m04/') ? { status: 403 } : url.includes('/m01/') && failing ? { status: 404 } : okRuns(url.includes('/m04/') ? 4 : 1)));
  h.watcher.update(snapshot(), true);
  await settle();
  await settle();
  failing = true;
  h.watcher.update(snapshot(), true, true);
  await settle();
  await settle();
  const m04 = h.watcher.current.actions['services/m04#main'];
  expect(m04.runs.map((r) => r.id)).toEqual([4]);
  expect(m04.error).toMatch(/rate limit or no access/);
  expect(h.watcher.current.actions['services/m01#main'].error).toMatch(/not available/);
  expect(h.watcher.current.actions['services/m02#main'].error).toBeNull();
  expect(h.watcher.current.status).toBe('ready');
});

test('a malformed runs answer is that repository\'s error, not the whole view\'s', async () => {
  const h = runsHarness((url) => (url.includes('/m04/') ? { status: 200, etag: 'x', json: { workflow_runs: 'no' } } : okRuns(1)));
  h.watcher.update(snapshot(), true);
  await settle();
  await settle();
  expect(h.watcher.current.status).toBe('ready');
  expect(h.watcher.current.actions['services/m04#main']).toMatchObject({ runs: [], error: 'unexpected workflow runs shape' });
  expect(h.watcher.current.actions['services/m01#main'].runs).toHaveLength(1);
});

test('without a REST reader no runs are read, and the view stays as before', async () => {
  const h = harness();
  h.watcher.update(snapshot(), true);
  await settle();
  expect(h.watcher.current.actions).toEqual({});
});

test('the page of a branch\'s runs: the pull request checks, else the Actions list of the branch', () => {
  const snap = snapshot();
  const actions = (branch: string): GitHubView['actions'] => ({ 'services/m04#main': { branch, error: null, runs: [] } });
  const withPr: GitHubView = { ...OFF, status: 'ready', actions: actions('feature'),
    byCheckout: { 'services/m04#main': { number: 91, title: 't', draft: false, checks: null, review: null, runs: null } } };
  expect(runsLink(snap, withPr, 'services/m04', 'services/m04#main')).toBe('https://github.com/example/m04/pull/91/checks');
  const noPr: GitHubView = { ...withPr, byCheckout: { 'services/m04#main': null } };
  expect(runsLink(snap, noPr, 'services/m04', 'services/m04#main')).toBe('https://github.com/example/m04/actions?query=branch%3Afeature');
  // Not read for this branch (it moved since), no hosted remote, unknown checkout, or GitHub off.
  expect(runsLink(snap, { ...noPr, actions: actions('other') }, 'services/m04', 'services/m04#main')).toBeNull();
  expect(runsLink(snap, noPr, 'services/m05', 'services/m05#main')).toBeNull();
  expect(runsLink(snap, noPr, 'services/m04', 'nope')).toBeNull();
  expect(runsLink(snap, OFF, 'services/m04', 'services/m04#main')).toBeNull();
});

test('a branch name with slashes and symbols is encoded in the Actions list link', () => {
  const snap = snapshot();
  const m04 = snap.repositories.find((r) => r.id === 'services/m04')!.checkouts[0];
  m04.branch = { state: 'exact', value: 'feat/a&b c#1' } as typeof m04.branch;
  const view: GitHubView = { ...OFF, status: 'ready', byCheckout: {}, actions: { [m04.id]: { branch: 'feat/a&b c#1', error: null, runs: [] } } };
  expect(runsLink(snap, view, 'services/m04', m04.id)).toBe('https://github.com/example/m04/actions?query=branch%3Afeat%2Fa%26b%20c%231');
});
