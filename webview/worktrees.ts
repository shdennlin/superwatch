// Which branches are checked out in a linked worktree, and what the labels show.
// Pure on purpose: the browser shows the path but never sends it back as a request.
import type { Checkout } from '../src/backend/contracts';

export type WorktreeEntry = Pick<Checkout, 'label' | 'kind' | 'branch' | 'path'>;
/** What a branch label's mark says: the worktree's name, its branch and path (shown on hover). */
export type WorktreeBadge = { name: string; branch: string | null; path: string | null };
export type LinkedWorktree = { name: string; branch: string | null; path: string | null };

/** Linked worktrees keyed by the branch each one has checked out. Detached and
 * unreadable worktrees have no branch to key by, and the main checkout never counts. */
export function linkedWorktreeByBranch<T extends WorktreeEntry>(checkouts: readonly T[]): Map<string, T> {
  const byBranch = new Map<string, T>();
  for (const checkout of checkouts) {
    if (checkout.kind !== 'worktree' || checkout.branch.state !== 'exact') continue;
    byBranch.set(checkout.branch.value, checkout);
  }
  return byBranch;
}

export function worktreeBadge(worktree: WorktreeEntry): WorktreeBadge {
  return { name: worktree.label, branch: worktree.branch.state === 'exact' ? worktree.branch.value : null, path: worktree.path };
}

/** The badge for every branch checked out in a linked worktree, by branch name. */
export function worktreeBadgesByBranch<T extends WorktreeEntry>(checkouts: readonly T[]): Map<string, WorktreeBadge> {
  return new Map([...linkedWorktreeByBranch(checkouts)].map(([branch, worktree]) => [branch, worktreeBadge(worktree)] as const));
}

/** Every linked worktree of a repository (detached ones included), never the main checkout. */
export function linkedWorktrees<T extends WorktreeEntry>(checkouts: readonly T[]): LinkedWorktree[] {
  return checkouts
    .filter((checkout) => checkout.kind === 'worktree')
    .map((checkout) => ({
      name: checkout.label,
      branch: checkout.branch.state === 'exact' ? checkout.branch.value : null,
      path: checkout.path,
    }));
}
