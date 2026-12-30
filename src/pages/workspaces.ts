/** Which linked checkouts belong to one piece of work: those in the same folder under
 * `.worktrees/` (or `worktrees/`). Pure and free of `vscode`, for host and browser. */
import type { Checkout, Snapshot } from '../backend/contracts';
import type { GitHubView } from '../github';

/** `name` is the workspace; `tag` names the checkout within its repository (the workspace,
 * with more of the folder when the repository has two checkouts there). */
export type CheckoutTag = { name: string; tag: string;
  /** Not in a worktrees folder: the name is only Git's, and says nothing about other checkouts. */
  loose?: true };

const FOLDERS = ['.worktrees', 'worktrees'];

export function checkoutTags(snapshot: Pick<Snapshot, 'repositories'> | null | undefined): Map<string, CheckoutTag> {
  const tags = new Map<string, CheckoutTag>();
  if (!snapshot) return tags;
  const root = snapshot.repositories.find((r) => r.relativePath === '.')?.checkouts.find((c) => c.kind === 'main')?.path ?? null;
  for (const repo of snapshot.repositories) {
    const found = repo.checkouts.filter((c) => c.kind !== 'main').map((checkout) => {
      const path = checkout.path ?? '';
      // Under the root, only the folders below it count (the root may itself be in a worktrees folder).
      const parts = (root !== null && path.startsWith(`${root}/`) ? path.slice(root.length + 1) : path).split('/');
      const at = parts.findIndex((part) => FOLDERS.includes(part));
      const name = at >= 0 && parts[at + 1] ? parts[at + 1] : checkout.label;
      // The folders between `.worktrees/` and the repository's own path.
      let below = at >= 0 ? parts.slice(at + 1).join('/') : name;
      if (repo.relativePath !== '.' && below.endsWith(`/${repo.relativePath}`)) below = below.slice(0, -repo.relativePath.length - 1);
      return { id: checkout.id, label: checkout.label, name, below, loose: !(at >= 0 && parts[at + 1]) };
    });
    const used = new Set<string>();
    for (const entry of found) {
      const shared = found.filter((other) => other.name === entry.name).length > 1;
      let tag = shared ? entry.below : entry.name;
      if (used.has(tag)) tag = `${tag} (${entry.label})`;
      used.add(tag);
      tags.set(entry.id, { name: entry.name, tag, ...(entry.loose ? { loose: true as const } : {}) });
    }
  }
  return tags;
}

/** A clone nothing was done in (as updating submodules leaves it): detached, clean and
 * with nothing unpushed. Anything unknown counts as something to show. */
export function untouchedClone(checkout: Checkout): boolean {
  const { branch, status, unpushed } = checkout;
  if (checkout.kind !== 'clone' || checkout.locked) return false;
  if (branch.state !== 'unavailable' || branch.reason !== 'detached') return false;
  if (status.state !== 'exact' || unpushed.state !== 'exact' || unpushed.value.warning) return false;
  const { staged, modified, untracked, conflicts } = status.value;
  return !staged && !modified && !untracked && !conflicts;
}

/** What stands between a linked checkout and its removal. */
export type CleanupKind = 'uncommitted' | 'unpushed' | 'stash' | 'ignored' | 'holds' | 'merged-check' | 'unmerged' | 'locked'
  | 'fresh' | 'unknown' | 'ready';
export type Cleanup = { state: CleanupKind; label: string; detail: string };

const cleanup = (state: CleanupKind, label: string, detail: string): Cleanup => ({ state, label, detail });
const count = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** `ready` only when every reading says nothing would be lost, by the rules of the
 * superproject's cleanup script; a reading that is missing is never taken as safe. */
export function cleanupState(checkout: Checkout, github: Pick<GitHubView, 'merged' | 'byCheckout'>): Cleanup {
  const { status, base, removal } = checkout;
  if (status.state !== 'exact') return cleanup('unknown', 'unknown', 'Its changes could not be read');
  const { staged, modified, untracked, conflicts } = status.value;
  if (staged || modified || untracked || conflicts) return cleanup('uncommitted', 'uncommitted', 'Has changes that are not committed');
  if (!removal || base.state !== 'exact') return cleanup('unknown', 'unknown', 'What removing it would lose could not be read');
  const { ahead } = base.value;
  if (ahead > 0 && !removal.headOnRemote) return cleanup('unpushed', 'unpushed', 'Has commits that are on no remote');
  if (removal.unpushedBranches) {
    return cleanup('unpushed', 'unpushed', `${count(removal.unpushedBranches, 'branch', 'branches')} of this clone on no remote`);
  }
  if (removal.stashes) return cleanup('stash', 'stash', `${count(removal.stashes, 'stash entry', 'stash entries')} kept only in this clone`);
  if (removal.ignoredCount) {
    const more = removal.ignoredCount - removal.ignored.length;
    return cleanup('ignored', `${removal.ignoredCount} ignored`,
      `Ignored files kept nowhere else: ${removal.ignored.join(', ')}${more > 0 ? ` and ${more} more` : ''}`);
  }
  if (checkout.locked) return cleanup('locked', 'locked', 'Locked: unlock it before removing');
  if (removal.fresh) {
    return checkout.branch.state === 'exact'
      ? cleanup('fresh', 'no commits yet', 'Its branch has no commit of its own: maybe work just started')
      : cleanup('fresh', 'detached, check', 'A detached worktree: check that nobody is working in it');
  }
  if (ahead === 0) return cleanup('ready', 'can remove', 'Nothing uncommitted, and its base has every commit');
  if (removal.patchMerged) return cleanup('ready', 'can remove', 'Every commit is in the base as the same patch');
  const commits = count(ahead, 'commit');
  const merged = github.merged[checkout.id];
  if (merged && !github.byCheckout[checkout.id]) {
    return cleanup('merged-check', 'PR merged, check', `Pull request #${merged.number} is merged, but ${commits} here are not in the base: a squash merge, or newer work`);
  }
  return cleanup('unmerged', `${ahead} not merged`, `${commits} not in the base yet`);
}

/** Every linked checkout's state. One that holds another (a worktree of the superproject
 * with its submodules inside) goes with it, so it is no readier than they are. */
export function cleanupStates(snapshot: Pick<Snapshot, 'repositories'> | null | undefined,
  github: Pick<GitHubView, 'merged' | 'byCheckout'>): Map<string, Cleanup> {
  const linked = (snapshot?.repositories ?? []).flatMap((repo) => repo.checkouts.filter((c) => c.kind !== 'main')
    .map((checkout) => ({ repo, checkout })));
  const states = new Map(linked.map(({ checkout }) => [checkout.id, cleanupState(checkout, github)] as const));
  for (const { checkout } of linked) {
    if (!checkout.path || states.get(checkout.id)!.state !== 'ready') continue;
    const held = linked.filter((other) => other.checkout.path?.startsWith(`${checkout.path}/`)
      && states.get(other.checkout.id)!.state !== 'ready');
    if (held.length) {
      states.set(checkout.id, cleanup('holds', 'holds unfinished',
        `Removing it also removes: ${held.map((other) => other.repo.relativePath).join(', ')}`));
    }
  }
  return states;
}
