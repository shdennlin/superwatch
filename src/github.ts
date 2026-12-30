/** Open pull requests, CI status and recent GitHub Actions runs from GitHub, the one place
 * Superwatch uses the network. Off unless the user turns on `superwatch.github.pullRequests`.
 * Read-only: one GraphQL query per check asks, for every checkout on a github.com remote, for
 * the open pull request whose head is the checkout's branch; then one REST request per
 * distinct repository and branch lists its newest workflow runs, as a conditional request
 * (`If-None-Match`), so an unchanged answer is a `304` that costs no rate limit. The token
 * comes from VS Code's GitHub sign-in through `GitHubDeps.token`; it is never stored, logged
 * or sent to the page. Free of `vscode` imports so the rules are unit-tested. */
import type { Snapshot } from './backend/contracts';
import { repositoryUrl } from './pulls';

export const GITHUB_GRAPHQL = 'https://api.github.com/graphql';
/** The only other origin: read-only GETs of a branch's workflow runs. */
export const GITHUB_REST = 'https://api.github.com';
/** Automatic checks run at most this often; a manual refresh, a sign-in or turning the
 * setting on checks at once. */
export const MIN_INTERVAL_MS = 60_000;
/** Checkouts asked about in one query. */
export const MAX_TARGETS = 100;
export const REQUEST_TIMEOUT_MS = 15_000;
const MAX_TITLE = 1_000;
/** Checks read per commit; GitHub's total is shown beside the count when it is more. */
export const MAX_CONTEXTS = 100;

export type Checks = 'success' | 'failure' | 'pending' | null;
export type Review = 'approved' | 'changesRequested' | 'reviewRequired' | null;
/** Per-check progress of the latest commit: how many checks are passed, running or failed.
 * `total` is every check GitHub has; `counted` is how many were read (at most 100). */
export type CheckCounts = { passed: number; running: number; failed: number; total: number; counted: number };
export type OpenPullRequest = { number: number; title: string; draft: boolean; checks: Checks; review: Review; runs: CheckCounts | null };
/** A pull request merged from a branch (the newest one GitHub lists for that head). */
export type MergedPullRequest = { number: number; title: string; mergedAt: string };

/** How a workflow run ended: passed, failed (or cancelled), still going, or skipped. */
export type RunState = 'success' | 'failure' | 'pending' | 'neutral';
/** One GitHub Actions run of a branch. `result` is GitHub's word for it (`success`,
 * `in_progress`, `cancelled`, …); `at` is when it was created (ISO). */
export type ActionRun = { id: number; workflow: string; state: RunState; result: string; event: string; at: string; url: string };
/** A branch's newest runs (newest first). On `error` the runs are the last good answer, if any. */
export type ActionRuns = { branch: string; runs: ActionRun[]; error: string | null };
/** Runs listed per branch. */
export const RUNS_PER_BRANCH = 5;
/** REST requests in flight at once. */
export const RUN_CONCURRENCY = 6;

export type GitHubStatus = 'off' | 'signedOut' | 'loading' | 'ready' | 'error';
export type GitHubView = {
  status: GitHubStatus;
  /** When the shown data was read (ISO), or null before the first answer. */
  at: string | null;
  error: string | null;
  /** Checkout ID → its branch's open pull request, or null when it has none. */
  byCheckout: Record<string, OpenPullRequest | null>;
  /** Checkout ID → the newest pull request merged from its branch, or null when there is none. */
  merged: Record<string, MergedPullRequest | null>;
  /** Checkout ID → the newest Actions runs of its branch (absent until read). */
  actions: Record<string, ActionRuns>;
  /** Checkout ID → why it was not asked about (detached, not on github.com, …). */
  skipped: Record<string, string>;
};

export const OFF: GitHubView = { status: 'off', at: null, error: null, byCheckout: {}, merged: {}, actions: {}, skipped: {} };

export type Target = { checkoutId: string; owner: string; name: string; branch: string };

/** Checkouts that can be asked about, and why the others are not. */
export function targets(snapshot: Snapshot | null): { targets: Target[]; skipped: Record<string, string> } {
  const out: Target[] = [];
  const skipped: Record<string, string> = {};
  for (const repo of snapshot?.repositories ?? []) {
    for (const checkout of repo.checkouts) {
      if (!checkout.web) skipped[checkout.id] = 'no hosted remote';
      else if (checkout.web.host !== 'github.com') skipped[checkout.id] = `${checkout.web.host} is not github.com`;
      else if (checkout.branch.state !== 'exact') skipped[checkout.id] = 'HEAD is not on a branch';
      else if (out.length >= MAX_TARGETS) skipped[checkout.id] = `more than ${MAX_TARGETS} checkouts`;
      else out.push({ checkoutId: checkout.id, owner: checkout.web.owner, name: checkout.web.name, branch: checkout.branch.value });
    }
  }
  return { targets: out, skipped };
}

/** One query with an alias per checkout; every value is a variable, never spliced in. */
export function buildQuery(list: readonly Target[]): { query: string; variables: Record<string, string> } {
  const variables: Record<string, string> = {};
  const params: string[] = [];
  const fields = list.map((t, i) => {
    variables[`o${i}`] = t.owner;
    variables[`n${i}`] = t.name;
    variables[`b${i}`] = t.branch;
    params.push(`$o${i}: String!, $n${i}: String!, $b${i}: String!`);
    // The merged list shares the request: the newest pull request merged from this branch.
    return `r${i}: repository(owner: $o${i}, name: $n${i}) { merged: pullRequests(headRefName: $b${i}, states: MERGED, first: 1, `
      + 'orderBy: {field: UPDATED_AT, direction: DESC}) { nodes { number title mergedAt } } '
      + `pullRequests(headRefName: $b${i}, states: OPEN, first: 1, `
      + 'orderBy: {field: UPDATED_AT, direction: DESC}) { nodes { number title isDraft reviewDecision '
      + 'commits(last: 1) { nodes { commit { statusCheckRollup { state contexts(first: '
      + `${MAX_CONTEXTS}) { totalCount nodes { __typename ... on CheckRun { status conclusion } ... on StatusContext { state } } } } } } } } } }`;
  });
  return { query: `query(${params.join(', ')}) { ${fields.join(' ')} }`, variables };
}

const CHECKS: Record<string, Checks> = { SUCCESS: 'success', FAILURE: 'failure', ERROR: 'failure', PENDING: 'pending', EXPECTED: 'pending' };
const REVIEWS: Record<string, Review> = { APPROVED: 'approved', CHANGES_REQUESTED: 'changesRequested', REVIEW_REQUIRED: 'reviewRequired' };

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

// A check run is passing, running or failed by its status and conclusion. A neutral or
// skipped check does not fail the commit, so it counts as passed; an unknown value is
// left out of every count (it still adds to the total).
const RUN_PASSED = new Set(['SUCCESS', 'NEUTRAL', 'SKIPPED', 'STALE']);
const RUN_FAILED = new Set(['FAILURE', 'TIMED_OUT', 'CANCELLED', 'ACTION_REQUIRED', 'STARTUP_FAILURE', 'ERROR']);
const STATUS_PASSED = new Set(['SUCCESS']);
const STATUS_FAILED = new Set(['FAILURE', 'ERROR']);
const STATUS_RUNNING = new Set(['PENDING', 'EXPECTED']);

/** Counts the rollup's contexts: check runs (by status and conclusion) and commit statuses. */
export function countChecks(contexts: unknown): CheckCounts | null {
  if (!isObject(contexts) || typeof contexts.totalCount !== 'number' || contexts.totalCount < 1) return null;
  const nodes = Array.isArray(contexts.nodes) ? contexts.nodes : [];
  const counts = { passed: 0, running: 0, failed: 0 };
  for (const node of nodes) {
    if (!isObject(node)) continue;
    if (node.__typename === 'CheckRun') {
      if (node.status !== 'COMPLETED') counts.running += 1;
      else if (typeof node.conclusion === 'string' && RUN_PASSED.has(node.conclusion)) counts.passed += 1;
      else if (typeof node.conclusion === 'string' && RUN_FAILED.has(node.conclusion)) counts.failed += 1;
    } else if (node.__typename === 'StatusContext' && typeof node.state === 'string') {
      if (STATUS_PASSED.has(node.state)) counts.passed += 1;
      else if (STATUS_FAILED.has(node.state)) counts.failed += 1;
      else if (STATUS_RUNNING.has(node.state)) counts.running += 1;
    }
  }
  return { ...counts, total: contexts.totalCount, counted: nodes.length };
}

/** A small coloured label for the PR popover: a glyph (may be empty), a tone and words. */
export type Chip = { tone: 'ok' | 'error' | 'pending' | 'muted'; glyph: string; label: string };

/** The popover's check chips: a non-zero count each, then the total. A zero count is left
 * out; when GitHub has more checks than were read, the chip says how many were read. */
export function checkChips(runs: CheckCounts): Chip[] {
  const chips: Chip[] = [];
  if (runs.passed) chips.push({ tone: 'ok', glyph: '✓', label: `${runs.passed} passed` });
  if (runs.running) chips.push({ tone: 'pending', glyph: '●', label: `${runs.running} running` });
  if (runs.failed) chips.push({ tone: 'error', glyph: '✗', label: `${runs.failed} failed` });
  if (!chips.length) return [{ tone: 'muted', glyph: '', label: `${runs.total} checks` }];
  if (runs.counted < runs.total) return [...chips, { tone: 'muted', glyph: '', label: `first ${runs.counted} of ${runs.total} read` }];
  return runs.total > 1 ? [...chips, { tone: 'muted', glyph: '', label: `${runs.total} total` }] : chips;
}

/** The popover's review chip, or null when there is no review decision. */
export function reviewChip(review: Review): Chip {
  switch (review) {
    case 'approved': return { tone: 'ok', glyph: '✓', label: 'approved' };
    case 'changesRequested': return { tone: 'error', glyph: '✗', label: 'changes requested' };
    case 'reviewRequired': return { tone: 'pending', glyph: '●', label: 'review required' };
    default: return { tone: 'muted', glyph: '', label: 'no review' };
  }
}

function pullRequest(node: unknown): OpenPullRequest {
  if (!isObject(node) || !Number.isSafeInteger(node.number) || (node.number as number) < 1
    || typeof node.title !== 'string' || typeof node.isDraft !== 'boolean') {
    throw new Error('unexpected pull request shape');
  }
  const commit = isObject(node.commits) && Array.isArray(node.commits.nodes) ? node.commits.nodes[0] : undefined;
  const rollup = isObject(commit) && isObject(commit.commit) ? commit.commit.statusCheckRollup : null;
  const state = isObject(rollup) && typeof rollup.state === 'string' ? rollup.state : null;
  const review = typeof node.reviewDecision === 'string' ? node.reviewDecision : null;
  return {
    number: node.number as number,
    title: node.title.slice(0, MAX_TITLE),
    draft: node.isDraft,
    checks: state ? CHECKS[state] ?? null : null,
    review: review ? REVIEWS[review] ?? null : null,
    runs: isObject(rollup) ? countChecks(rollup.contexts) : null,
  };
}

/** The answer per checkout. A repository GitHub cannot show (missing, no access) is
 * skipped with GitHub's message; anything malformed throws. */
function mergedPullRequest(node: unknown): MergedPullRequest {
  if (!isObject(node) || !Number.isSafeInteger(node.number) || (node.number as number) < 1
    || typeof node.title !== 'string' || typeof node.mergedAt !== 'string') {
    throw new Error('unexpected merged pull request shape');
  }
  return { number: node.number as number, title: node.title.slice(0, MAX_TITLE), mergedAt: node.mergedAt };
}

export function parseResponse(json: unknown, list: readonly Target[]):
  { byCheckout: Record<string, OpenPullRequest | null>; merged: Record<string, MergedPullRequest | null>; skipped: Record<string, string> } {
  if (!isObject(json)) throw new Error('GitHub sent an unexpected response');
  const data = isObject(json.data) ? json.data : {};
  const errors = Array.isArray(json.errors) ? json.errors : [];
  const errorFor = (alias: string) => {
    const hit = errors.find((e) => isObject(e) && Array.isArray(e.path) && e.path[0] === alias);
    return isObject(hit) && typeof hit.message === 'string' ? hit.message.slice(0, 300) : null;
  };
  if (!isObject(json.data) && errors.length) {
    const first = errors[0];
    throw new Error(isObject(first) && typeof first.message === 'string' ? first.message.slice(0, 300) : 'GitHub refused the query');
  }
  const byCheckout: Record<string, OpenPullRequest | null> = {};
  const merged: Record<string, MergedPullRequest | null> = {};
  const skipped: Record<string, string> = {};
  list.forEach((t, i) => {
    const repo = data[`r${i}`];
    if (!isObject(repo)) {
      skipped[t.checkoutId] = errorFor(`r${i}`) ?? `${t.owner}/${t.name} is not visible on GitHub`;
      return;
    }
    const nodes = isObject(repo.pullRequests) && Array.isArray(repo.pullRequests.nodes) ? repo.pullRequests.nodes : null;
    if (!nodes) throw new Error('unexpected pull request list shape');
    byCheckout[t.checkoutId] = nodes.length ? pullRequest(nodes[0]) : null;
    const mergedNodes = isObject(repo.merged) && Array.isArray(repo.merged.nodes) ? repo.merged.nodes : [];
    merged[t.checkoutId] = mergedNodes.length ? mergedPullRequest(mergedNodes[0]) : null;
  });
  return { byCheckout, merged, skipped };
}

/** The REST URL of a branch's newest workflow runs. Owner, name and branch are encoded, never spliced in. */
export function runsUrl(t: Pick<Target, 'owner' | 'name' | 'branch'>): string {
  const query = new URLSearchParams({ branch: t.branch, per_page: String(RUNS_PER_BRANCH) });
  return `${GITHUB_REST}/repos/${encodeURIComponent(t.owner)}/${encodeURIComponent(t.name)}/actions/runs?${query}`;
}

/** A run's page on github.com; anything else is not a link Superwatch will open. */
const RUN_PAGE = /^https:\/\/github\.com\/[^/\s]+\/[^/\s]+\/actions\/runs\/\d+(?:\/attempts\/\d+)?$/;
const MAX_WORKFLOW = 200;
const RUN_NEUTRAL = new Set(['neutral', 'skipped', 'stale']);

function runState(status: string, conclusion: string | null): RunState {
  if (status !== 'completed') return 'pending';
  if (conclusion === 'success') return 'success';
  if (conclusion !== null && RUN_NEUTRAL.has(conclusion)) return 'neutral';
  return 'failure';
}

/** The runs of a `GET …/actions/runs` answer, newest first, at most `RUNS_PER_BRANCH`. A
 * run without a github.com page is left out; a malformed answer throws. */
export function parseRuns(json: unknown): ActionRun[] {
  if (!isObject(json) || !Array.isArray(json.workflow_runs)) throw new Error('unexpected workflow runs shape');
  const runs: ActionRun[] = [];
  for (const node of json.workflow_runs) {
    if (!isObject(node)) throw new Error('unexpected workflow run shape');
    const { id, name, display_title: title, event, status, conclusion, created_at: at, html_url: url } = node;
    if (!Number.isSafeInteger(id) || (id as number) < 1 || typeof status !== 'string' || typeof event !== 'string'
      || typeof at !== 'string' || Number.isNaN(Date.parse(at)) || typeof url !== 'string') {
      throw new Error('unexpected workflow run shape');
    }
    if (!RUN_PAGE.test(url)) continue;
    const workflow = typeof name === 'string' && name ? name : typeof title === 'string' ? title : 'workflow';
    const ended = typeof conclusion === 'string' ? conclusion : null;
    runs.push({ id: id as number, workflow: workflow.slice(0, MAX_WORKFLOW), state: runState(status, ended),
      result: (ended ?? status).slice(0, 40), event: event.slice(0, 40), at, url });
    if (runs.length === RUNS_PER_BRANCH) break;
  }
  return runs;
}

/** The github.com page of run `runId` of a checkout's branch, from the runs the host read; `null` when it is not one. */
export function runLink(view: GitHubView, checkoutId: string, runId: number): string | null {
  const url = view.actions[checkoutId]?.runs.find((run) => run.id === runId)?.url;
  return url && RUN_PAGE.test(url) ? url : null;
}

/** The page that shows every workflow of a checkout's branch at once: the checks of its open
 * pull request, else the repository's Actions list filtered to the branch. Built from the
 * snapshot and the runs the host read, so the page supplies nothing; `null` when the checkout
 * has no hosted github.com remote, no exact branch, or its runs were not read for that branch. */
export function runsLink(snapshot: Snapshot | null, view: GitHubView, repoId: string, checkoutId: string): string | null {
  const checkout = snapshot?.repositories.find((r) => r.id === repoId)?.checkouts.find((c) => c.id === checkoutId);
  const web = checkout?.web;
  const branch = checkout?.branch.state === 'exact' ? checkout.branch.value : null;
  if (!web || web.host.toLowerCase() !== 'github.com' || branch === null || view.actions[checkoutId]?.branch !== branch) return null;
  const pr = view.byCheckout[checkoutId];
  return pr ? `${repositoryUrl(web)}/pull/${pr.number}/checks`
    : `${repositoryUrl(web)}/actions?query=${encodeURIComponent(`branch:${branch}`)}`;
}

export interface GitHubDeps {
  enabled(): boolean;
  /** A token from VS Code's GitHub sign-in; `interactive` may show the sign-in prompt. */
  token(interactive: boolean): Promise<string | null>;
  /** POST a query; resolves with the HTTP status and parsed body. */
  post(body: string, token: string, signal: AbortSignal): Promise<{ status: number; json: unknown }>;
  /** GET a REST URL, sending `etag` as `If-None-Match` when there is one. Without it, no runs are read. */
  get?(url: string, token: string, etag: string | null, signal: AbortSignal): Promise<{ status: number; etag: string | null; json: unknown }>;
  now(): number;
  render(view: GitHubView): void;
}

/** Checks after snapshots, throttled; one request at a time, the newest wins. */
export class PullRequestWatcher {
  private view: GitHubView = OFF;
  private lastCheck = -Infinity;
  private lastKey = '';
  private running: AbortController | null = null;
  /** The last answer per runs URL, with its ETag, so an unchanged answer is a 304. */
  private readonly runCache = new Map<string, { etag: string; runs: ActionRun[] }>();
  /** Requests sent to GitHub (diagnostics and tests). */
  requests = 0;
  /** Of those, the REST requests for workflow runs, and how many came back `304`. */
  runRequests = 0;
  runsNotModified = 0;

  constructor(private readonly deps: GitHubDeps) {}

  get current(): GitHubView {
    return this.view;
  }

  /** After a snapshot, while focused; `force` skips the throttle (manual refresh). */
  update(snapshot: Snapshot | null, focused: boolean, force = false): void {
    if (!this.deps.enabled()) {
      this.stop();
      if (this.view.status !== 'off') this.set(OFF);
      return;
    }
    if (!focused || !snapshot) return;
    const { targets: list, skipped } = targets(snapshot);
    const key = JSON.stringify(list);
    const due = force || key !== this.lastKey || this.deps.now() - this.lastCheck >= MIN_INTERVAL_MS;
    if (!due || (this.running && !force && key === this.lastKey)) return;
    void this.check(list, skipped, key, false);
  }

  /** Ask VS Code to sign in (a user action), then check at once. */
  async signIn(snapshot: Snapshot | null): Promise<void> {
    if (!this.deps.enabled() || !snapshot) return;
    const { targets: list, skipped } = targets(snapshot);
    await this.check(list, skipped, JSON.stringify(list), true);
  }

  private async check(list: Target[], skipped: Record<string, string>, key: string, interactive: boolean): Promise<void> {
    this.stop();
    const controller = new AbortController();
    this.running = controller;
    this.lastKey = key;
    this.lastCheck = this.deps.now();
    if (!list.length) {
      this.running = null;
      this.set({ status: 'ready', at: new Date(this.deps.now()).toISOString(), error: null, byCheckout: {}, merged: {}, actions: {}, skipped });
      return;
    }
    let token: string | null;
    try {
      token = await this.deps.token(interactive);
    } catch {
      token = null;
    }
    if (controller.signal.aborted) return;
    if (!token) {
      this.running = null;
      this.set({ ...this.view, status: 'signedOut', error: null, skipped });
      return;
    }
    this.set({ ...this.view, status: 'loading' });
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      this.requests += 1;
      const { status, json } = await this.deps.post(JSON.stringify(buildQuery(list)), token, controller.signal);
      if (controller.signal.aborted && this.running !== controller) return;
      if (status === 401) {
        this.set({ ...this.view, status: 'signedOut', error: 'GitHub did not accept the sign-in' });
        return;
      }
      if (status < 200 || status >= 300) throw new Error(`GitHub answered HTTP ${status}`);
      const answer = parseResponse(json, list);
      const asked = list.filter((t) => !answer.skipped[t.checkoutId]);
      // The pull requests show first; the runs of a branch that is still the same stay until they are read.
      const kept: Record<string, ActionRuns> = {};
      for (const t of asked) {
        const before = this.view.actions[t.checkoutId];
        if (before?.branch === t.branch) kept[t.checkoutId] = before;
      }
      this.set({ status: 'ready', at: new Date(this.deps.now()).toISOString(), error: null,
        byCheckout: answer.byCheckout, merged: answer.merged, actions: kept, skipped: { ...skipped, ...answer.skipped } });
      if (this.deps.get) {
        const actions = await this.readRuns(asked, token, controller);
        if (this.running === controller && !controller.signal.aborted) this.set({ ...this.view, actions });
      }
    } catch (error) {
      if (this.running !== controller) return;
      const message = controller.signal.aborted ? 'GitHub did not answer in time' : error instanceof Error ? error.message : String(error);
      // The previous answer stays on screen, marked by the error.
      this.set({ ...this.view, status: 'error', error: message.slice(0, 300) });
    } finally {
      clearTimeout(timer);
      if (this.running === controller) this.running = null;
    }
  }

  /** The newest runs of every distinct repository and branch among `list`, a few requests at a
   * time. One that fails keeps the last good runs and says why; it never fails the others. */
  private async readRuns(list: readonly Target[], token: string, controller: AbortController): Promise<Record<string, ActionRuns>> {
    const get = this.deps.get!;
    const groups = new Map<string, Target[]>();
    for (const t of list) {
      const url = runsUrl(t);
      groups.set(url, [...(groups.get(url) ?? []), t]);
    }
    for (const url of [...this.runCache.keys()]) if (!groups.has(url)) this.runCache.delete(url);
    const actions: Record<string, ActionRuns> = {};
    const entries = [...groups];
    let next = 0;
    const worker = async () => {
      for (let i = next++; i < entries.length && !controller.signal.aborted; i = next++) {
        const [url, members] = entries[i];
        const cached = this.runCache.get(url);
        const request = new AbortController();
        const abort = () => request.abort();
        controller.signal.addEventListener('abort', abort, { once: true });
        const timer = setTimeout(abort, REQUEST_TIMEOUT_MS);
        let answer: ActionRuns;
        try {
          this.runRequests += 1;
          this.requests += 1;
          const { status, etag, json } = await get(url, token, cached?.etag ?? null, request.signal);
          if (status === 304 && cached) {
            this.runsNotModified += 1;
            answer = { branch: members[0].branch, runs: cached.runs, error: null };
          } else if (status >= 200 && status < 300) {
            const runs = parseRuns(json);
            if (etag) this.runCache.set(url, { etag, runs });
            else this.runCache.delete(url);
            answer = { branch: members[0].branch, runs, error: null };
          } else {
            throw new Error(status === 404 ? 'GitHub Actions is not available for this repository'
              : status === 403 ? 'GitHub refused the request (rate limit or no access)' : `GitHub answered HTTP ${status}`);
          }
        } catch (error) {
          const message = request.signal.aborted ? 'GitHub did not answer in time' : error instanceof Error ? error.message : String(error);
          const before = this.view.actions[members[0].checkoutId];
          answer = { branch: members[0].branch, runs: before?.branch === members[0].branch ? before.runs : [], error: message.slice(0, 300) };
        } finally {
          clearTimeout(timer);
          controller.signal.removeEventListener('abort', abort);
        }
        for (const t of members) actions[t.checkoutId] = answer;
      }
    };
    await Promise.all(Array.from({ length: Math.min(RUN_CONCURRENCY, entries.length) }, worker));
    return actions;
  }

  private stop(): void {
    this.running?.abort();
    this.running = null;
  }

  private set(view: GitHubView): void {
    this.view = view;
    this.deps.render(view);
  }

  dispose(): void {
    this.stop();
  }
}

/** The one network call: a POST of a read-only query to GitHub's GraphQL endpoint. */
export async function postGraphql(body: string, token: string, signal: AbortSignal): Promise<{ status: number; json: unknown }> {
  const response = await fetch(GITHUB_GRAPHQL, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'User-Agent': 'superwatch-vscode' },
    body,
    signal,
    redirect: 'error',
  });
  let json: unknown = null;
  try {
    json = await response.json();
  } catch {
    json = null;
  }
  return { status: response.status, json };
}

/** A read-only REST GET with an optional `If-None-Match`; the answer carries its `ETag`. */
export async function getRest(url: string, token: string, etag: string | null, signal: AbortSignal):
  Promise<{ status: number; etag: string | null; json: unknown }> {
  // Only a URL `runsUrl` built: the fixed REST origin and an encoded repository path.
  if (!url.startsWith(`${GITHUB_REST}/repos/`)) throw new Error('not a GitHub REST URL');
  const response = await fetch(url, {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'superwatch-vscode', ...(etag ? { 'If-None-Match': etag } : {}),
    },
    signal,
    redirect: 'error',
  });
  let json: unknown = null;
  if (response.status !== 304) {
    try {
      json = await response.json();
    } catch {
      json = null;
    }
  }
  return { status: response.status, etag: response.headers.get('etag'), json };
}
