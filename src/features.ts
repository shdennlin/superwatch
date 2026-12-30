/** Features that span repositories: the same branch name, whatever its prefix (`feat/x` and
 * `docs/x`), checked out in two or more repositories is one feature. Main and integration branches (`develop`, `main`, ...) and a
 * detached HEAD are never a feature, because every repository has them. */
import { checkoutTags, cleanupState, cleanupStates } from './pages/workspaces';
import type { Checkout, Repository, Snapshot } from './backend/contracts';
import { branchKind, type BranchGroups } from './branches';
import type { GitHubView } from './github';

/** How many feature colours there are (`--sw-feature-0` .. `--sw-feature-5` in the CSS). */
export const FEATURE_COLORS = 6;

export interface Feature {
  /** The shared branch name without its prefix (`featureName`). */
  name: string;
  /** How many different repositories have it checked out (worktrees included). */
  repos: number;
  /** Colour slot, from the name alone, so a feature keeps its colour across refreshes. */
  color: number;
}

/** FNV-1a: a small, stable string hash. */
function hash(name: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < name.length; i += 1) {
    h ^= name.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h;
}

export const featureColor = (name: string): number => hash(name) % FEATURE_COLORS;

/** What a branch is compared by: its name after the first `/` (`feat/ui/x` is `ui/x`). `null`
 * for main and integration branches, told by the full name: `feat/develop` is not `develop`. */
export function featureName(branch: string, groups: BranchGroups): string | null {
  if (branchKind(branch, groups) !== 'other') return null;
  return branch.slice(branch.indexOf('/') + 1);
}

/** The features of a snapshot, by `featureName`. A name counts once per repository. */
export function featuresOf(snapshot: Pick<Snapshot, 'repositories'>, groups: BranchGroups): Map<string, Feature> {
  const repos = new Map<string, Set<string>>();
  for (const repo of snapshot.repositories) {
    for (const checkout of repo.checkouts) {
      if (checkout.branch.state !== 'exact') continue;
      const name = featureName(checkout.branch.value, groups);
      if (name === null) continue;
      const set = repos.get(name) ?? new Set<string>();
      set.add(repo.id);
      repos.set(name, set);
    }
  }
  const features = new Map<string, Feature>();
  for (const [name, set] of repos) {
    if (set.size >= 2) features.set(name, { name, repos: set.size, color: featureColor(name) });
  }
  return features;
}

// ---- Group by Feature ----------------------------------------------------------

/** Ticket numbers such as `acme-240` or `ABC-12` (the `superwatch.ticketPattern` default). */
export const DEFAULT_TICKET_PATTERN = '[a-z]+-\\d+';
const MAX_PATTERN = 200;

/** A usable ticket pattern, and what was wrong with the user's when the default stands in. */
export type TicketSetting = { pattern: string; problem: string | null };

const compile = (pattern: string) => new RegExp(`(?<![a-z0-9])(?:${pattern})(?![a-z0-9])`, 'i');

/** The `superwatch.ticketPattern` setting. Empty turns ticket numbers off; an invalid one is
 * reported and the default used. */
export function ticketSetting(raw: unknown): TicketSetting {
  if (raw === undefined || raw === null) return { pattern: DEFAULT_TICKET_PATTERN, problem: null };
  const bad = (why: string): TicketSetting => ({ pattern: DEFAULT_TICKET_PATTERN, problem: `superwatch.ticketPattern ${why}; using ${DEFAULT_TICKET_PATTERN}` });
  if (typeof raw !== 'string') return bad('must be text');
  if (raw.length > MAX_PATTERN) return bad(`is longer than ${MAX_PATTERN} characters`);
  try {
    // Alone first: a pattern such as `a)(b` is only valid inside the wrapper.
    void new RegExp(raw);
    compile(raw);
  } catch {
    return bad('is not a valid regular expression');
  }
  return { pattern: raw, problem: null };
}

/** The ticket number in a checkout's branch or, for a worktree (often detached), in its folder
 * name. Lower case, matched as a whole word; `null` when there is none. */
export function ticketFinder(pattern: string): (checkout: Checkout) => string | null {
  if (pattern === '') return () => null;
  const re = compile(pattern);
  const find = (name: string) => re.exec(name)?.[0].toLowerCase() || null;
  return (checkout) => (checkout.branch.state === 'exact' ? find(checkout.branch.value) : null)
    ?? (checkout.kind !== 'main' ? find(checkout.label) : null);
}

/** A linked worktree that looks finished: its branch's pull request is merged and none is open,
 * nothing is uncommitted, and it has no commit its base lacks. A squash merge leaves such
 * commits, so it is not counted; neither is a locked worktree, or anything while GitHub is off. */
export function probablyDone(checkout: Checkout, github: Pick<GitHubView, 'byCheckout' | 'merged'>): boolean {
  if (checkout.kind !== 'worktree' || checkout.locked || cleanupState(checkout, github).state !== 'ready') return false;
  if (!github.merged[checkout.id] || github.byCheckout[checkout.id]) return false;
  if (checkout.status.state !== 'exact' || checkout.base.state !== 'exact') return false;
  const { staged, modified, untracked, conflicts } = checkout.status.value;
  return !staged && !modified && !untracked && !conflicts && checkout.base.value.ahead === 0;
}

export type FeatureMember = { repo: Repository; checkout: Checkout | undefined };
export type FeatureGroup = {
  /** The ticket in lower case, or the shared branch name without its prefix. */
  key: string; title: string; members: FeatureMember[];
  /** Every ticket and branch name joined into it. */
  keys: string[];
  /** Different repositories among the members. */
  repos: number;
  /** Checkouts of this feature that are in `done` instead. */
  done: number;
};

/** Checkouts by the work they belong to: those sharing a ticket number or a `featureName`, and
 * those in one folder under `.worktrees/`, chained together. A group needs two checkouts; a single
 * one stays in `other`, so one-row groups do not pile up. It is titled by its ticket, else its
 * branch, else its folder. Newest ticket first, then by name: an order that commits do not change.
 * Members, `done` and `other` keep the order of `repositories` (the tree's), each repository's main
 * checkout before its worktrees. `tally` counts the pieces of work that have a linked checkout,
 * lone ones included, and how many of them can be removed. */
export function groupByFeature(repositories: readonly Repository[], groups: BranchGroups, pattern: string,
  github: Pick<GitHubView, 'byCheckout' | 'merged'>): {
    features: FeatureGroup[]; done: FeatureMember[]; other: FeatureMember[]; tally: { total: number; ready: number } } {
  const ticketOf = ticketFinder(pattern);
  const shared = featuresOf({ repositories: [...repositories] }, groups);
  const folders = checkoutTags({ repositories: [...repositories] });
  const everyone: FeatureMember[] = repositories.flatMap((repo) =>
    (repo.checkouts.length ? [...repo.checkouts].sort((a, b) => Number(b.kind === 'main') - Number(a.kind === 'main')) : [undefined])
      .map((checkout) => ({ repo, checkout })));
  // What each member has in common with others.
  const keysOf = ({ checkout }: FeatureMember): string[] => {
    if (!checkout) return [];
    const found = folders.get(checkout.id);
    const folder = found === undefined || found.loose ? undefined : found.name;
    const ticket = ticketOf(checkout) ?? (folder === undefined ? null : ticketOf({ ...checkout, label: folder }));
    const branch = checkout.branch.state === 'exact' ? featureName(checkout.branch.value, groups) : null;
    return [...(ticket === null ? [] : [`ticket:${ticket}`]),
      ...(ticket === null && branch !== null && shared.has(branch) ? [`branch:${branch}`] : []),
      ...(folder === undefined ? [] : [`folder:${folder}`])];
  };
  // Union-find over the members, joined by any key they share.
  const parent = everyone.map((_, i) => i);
  const root = (i: number): number => (parent[i] === i ? i : (parent[i] = root(parent[i])));
  const first = new Map<string, number>();
  const keys = everyone.map(keysOf);
  keys.forEach((own, i) => {
    for (const key of own) {
      const other = first.get(key);
      if (other === undefined) first.set(key, i); else parent[root(i)] = root(other);
    }
  });
  // A checkout inside another (a superproject worktree and its submodules) goes with it.
  everyone.forEach(({ checkout }, i) => {
    if (!checkout?.path || checkout.kind === 'main') return;
    everyone.forEach((other, j) => {
      if (other.checkout && other.checkout.kind !== 'main' && other.checkout.path?.startsWith(`${checkout.path}/`)) parent[root(j)] = root(i);
    });
  });
  const found = new Map<number, number[]>();
  keys.forEach((own, i) => {
    if (own.length || (everyone[i].checkout && everyone[i].checkout!.kind !== 'main')) found.set(root(i), [...found.get(root(i)) ?? [], i]);
  });
  const states = cleanupStates({ repositories: [...repositories] }, github);
  const tally = { total: 0, ready: 0 };
  const isDone = (m: FeatureMember) => m.checkout !== undefined && probablyDone(m.checkout, github)
    && states.get(m.checkout.id)?.state === 'ready';
  const grouped = new Set<FeatureMember>();
  const features: (FeatureGroup & { ticket: boolean })[] = [];
  for (const indexes of found.values()) {
    const members = indexes.map((i) => everyone[i]);
    const linked = members.flatMap((m) => (m.checkout && m.checkout.kind !== 'main' ? [m.checkout] : []));
    if (linked.length) {
      tally.total += 1;
      if (linked.every((c) => states.get(c.id)?.state === 'ready')) tally.ready += 1;
    }
    if (members.length < 2) continue;
    for (const m of members) grouped.add(m);
    const active = members.filter((m) => !isDone(m));
    if (!active.length) continue;
    const named = (kind: string) => [...new Set(indexes.flatMap((i) => keys[i]).filter((k) => k.startsWith(`${kind}:`))
      .map((k) => k.slice(kind.length + 1)))].sort((a, b) => b.localeCompare(a, 'en', { numeric: true }));
    const tickets = named('ticket');
    const names = tickets.length ? tickets : named('branch').length ? named('branch') : named('folder').length ? named('folder')
      : [active[0].checkout!.label];
    const title = (tickets.length ? names[0].toUpperCase() : names[0]) + (names.length > 1 ? ` +${names.length - 1}` : '');
    features.push({ key: names[0], keys: [...tickets, ...named('branch'), ...named('folder')], title, ticket: tickets.length > 0, members: active,
      repos: new Set(active.map((m) => m.repo.id)).size, done: members.length - active.length });
  }
  features.sort((a, b) => Number(b.ticket) - Number(a.ticket)
    || (a.ticket ? b.key.localeCompare(a.key, 'en', { numeric: true }) : a.key.localeCompare(b.key, 'en')));
  return {
    features: features.map(({ ticket: _ticket, ...feature }) => feature),
    done: everyone.filter(isDone),
    other: everyone.filter((m) => !grouped.has(m) && !isDone(m)),
    tally,
  };
}

export type LooseRef = { repo: Repository; name: string; tip: string };

/** Unfinished branches no worktree holds, under the feature whose ticket or name they carry,
 * or in `rest`. Merged ones are only counted; integration and main branches are not work. */
export function placeLooseBranches(repositories: readonly Repository[], features: readonly { key: string; keys: readonly string[] }[],
  groups: BranchGroups, pattern: string): { byFeature: Map<string, LooseRef[]>; rest: LooseRef[]; merged: number } {
  const ticket = pattern === '' ? null : compile(pattern);
  const byFeature = new Map<string, LooseRef[]>();
  const rest: LooseRef[] = [];
  let merged = 0;
  for (const repo of repositories) {
    for (const branch of repo.looseBranches ?? []) {
      if (branchKind(branch.name, groups) !== 'other') continue;
      if (branch.merged) { merged += 1; continue; }
      const own = [ticket?.exec(branch.name)?.[0].toLowerCase(), featureName(branch.name, groups)];
      const feature = features.find((f) => own.some((name) => name && f.keys.includes(name)));
      const ref = { repo, name: branch.name, tip: branch.tip };
      if (!feature) rest.push(ref);
      else byFeature.set(feature.key, [...byFeature.get(feature.key) ?? [], ref]);
    }
  }
  return { byFeature, rest, merged };
}
