/** Repository groups: named sets of checkouts the Overview and walls can be grouped by
 * and custom pages can show (`@name`). Groups come from two places: the user's own,
 * kept with the saved views (edited in Superwatch), and the `superwatch.repoGroups`
 * setting (for example a team's `.vscode/settings.json`). A workspace group overrides a
 * settings group of the same name. Pure; shared by host and browser.
 *
 * A member token is a root-relative repository path (`.` for the root), a path with a
 * worktree (`services/m02#wt`), a basename that names exactly one repository, or
 * `@other-group` (nested, cycles ignored). */
import type { Checkout, Repository, Snapshot } from '../backend/contracts';
import type { Selector } from './model';

export type GroupSource = 'workspace' | 'settings';
export type RepoGroup = { name: string; members: string[]; source: GroupSource };
export type SavedGroup = { name: string; members: string[] };

export const GROUP_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
export const MAX_GROUPS = 100;
export const MAX_MEMBERS = 256;
const MAX_TOKEN = 4096 + 257;

export function validGroupName(name: string): boolean {
  return GROUP_NAME.test(name);
}

export function validToken(token: string): boolean {
  return token.length > 0 && token.length <= MAX_TOKEN && !/[\u0000-\u001f\u007f\\]/.test(token)
    && (token.startsWith('@') ? validGroupName(token.slice(1)) : !token.startsWith('/') && !token.split('#')[0].split('/').includes('..'));
}

/** The `superwatch.repoGroups` setting, leniently: invalid names, members or shapes are
 * dropped and reported, never fatal. */
export function groupsFromSetting(raw: unknown): { groups: RepoGroup[]; problems: string[] } {
  const groups: RepoGroup[] = [];
  const problems: string[] = [];
  if (raw === undefined || raw === null) return { groups, problems };
  if (typeof raw !== 'object' || Array.isArray(raw)) return { groups, problems: ['superwatch.repoGroups must be an object'] };
  for (const [name, value] of Object.entries(raw as Record<string, unknown>)) {
    if (groups.length >= MAX_GROUPS) { problems.push(`more than ${MAX_GROUPS} groups`); break; }
    if (!validGroupName(name)) { problems.push(`group name "${name.slice(0, 80)}" is not allowed`); continue; }
    if (!Array.isArray(value)) { problems.push(`group ${name} must list members`); continue; }
    const members = value.filter((v): v is string => typeof v === 'string').map((v) => v.trim()).filter(validToken);
    if (members.length !== value.length) problems.push(`group ${name}: some members were ignored`);
    groups.push({ name, members: [...new Set(members)].slice(0, MAX_MEMBERS), source: 'settings' });
  }
  return { groups, problems };
}

/** Workspace groups first (they override settings groups of the same name), then the
 * remaining settings groups, each in its own order. */
export function mergeGroups(workspace: readonly SavedGroup[], settings: readonly RepoGroup[]): RepoGroup[] {
  const own = workspace.map((g): RepoGroup => ({ ...g, source: 'workspace' }));
  const names = new Set(own.map((g) => g.name));
  return [...own, ...settings.filter((g) => !names.has(g.name))];
}

export type Member = { repo: Repository; checkout: Checkout };

/** The checkouts a group names, in token order, without duplicates; tokens that match
 * nothing are listed so the page can say so. */
export function resolveGroup(snapshot: Snapshot | null, groups: readonly RepoGroup[], name: string):
  { members: Member[]; unresolved: string[] } {
  const members: Member[] = [];
  const unresolved: string[] = [];
  const seen = new Set<string>();
  const repos = snapshot?.repositories ?? [];
  // Each group is expanded at most once per resolve: that ends cycles, and keeps a
  // shared (possibly hostile) settings file from nesting groups into exponential work.
  // Members are de-duplicated anyway, so a second expansion could add nothing.
  const expanded = new Set<string>();
  const visit = (group: string) => {
    if (expanded.has(group)) return;
    expanded.add(group);
    const found = groups.find((g) => g.name === group);
    if (!found) { unresolved.push(`@${group}`); return; }
    for (const token of found.members) {
      if (token.startsWith('@')) { visit(token.slice(1)); continue; }
      const [repoPart, worktree] = token.split('#', 2);
      let repo = repos.find((r) => r.relativePath === repoPart);
      if (!repo && !repoPart.includes('/')) {
        const byName = repos.filter((r) => r.relativePath.split('/').at(-1) === repoPart);
        if (byName.length === 1) repo = byName[0];
      }
      const checkout = repo && (worktree === undefined
        ? repo.checkouts.find((c) => c.kind === 'main')
        : repo.checkouts.find((c) => selectorName(c) === worktree));
      if (!repo || !checkout) { unresolved.push(token); continue; }
      if (seen.has(checkout.id)) continue;
      seen.add(checkout.id);
      members.push({ repo, checkout });
    }
  };
  visit(name);
  return { members, unresolved };
}

/** Section keys an order can be kept for: a group or Other (`attention` and `rest` only in
 * orders saved while there was a Needs attention grouping). */
export const SECTION_KEY = /^(group:[A-Za-z0-9][A-Za-z0-9._-]{0,63}|other|attention|rest)$/;
export const MAX_ORDERED = 1000;

/** Groups in the user's order (names not in it keep their place after those that are). */
export function orderGroups<T extends { name: string }>(groups: readonly T[], order: readonly string[]): T[] {
  const rank = (name: string) => { const i = order.indexOf(name); return i < 0 ? Number.MAX_SAFE_INTEGER : i; };
  return groups.map((g, i) => ({ g, i })).sort((a, b) => rank(a.g.name) - rank(b.g.name) || a.i - b.i).map(({ g }) => g);
}

/** A custom page source naming a group: `{ repo: '@name', worktree: null }`. */
export function groupOf(selector: Selector): string | null {
  return selector.repo.startsWith('@') && selector.worktree === null ? selector.repo.slice(1) : null;
}

/** How pages and groups name a checkout: `null` for the main one, a linked worktree's name,
 * `clone:<name>` for an independent clone (Git allows no `:` in a worktree name). */
export function selectorName(checkout: Pick<Checkout, 'kind' | 'label'>): string | null {
  return checkout.kind === 'main' ? null : checkout.kind === 'clone' ? `clone:${checkout.label}` : checkout.label;
}

/** A checkout's name after its repository: `worktree eval`, `clone in eval`, `''` for main. */
export function linkedName(checkout: Pick<Checkout, 'kind' | 'label'>): string {
  return checkout.kind === 'main' ? '' : checkout.kind === 'clone' ? `clone in ${checkout.label}` : `worktree ${checkout.label}`;
}

/** A selector as words, for one that may not resolve. */
export function selectorLabel(repo: string, name: string | null): string {
  if (name === null) return repo;
  return `${repo} · ${name.startsWith('clone:') ? `clone in ${name.slice(6)}` : `worktree ${name}`}`;
}

/** The token a group editor stores for a checkout: its exact path (and worktree). */
export function tokenFor(repo: Repository, checkout: Checkout): string {
  const name = selectorName(checkout);
  return name === null ? repo.relativePath : `${repo.relativePath}#${name}`;
}
