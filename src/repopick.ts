/** The repositories the Open Repository Graph picker offers: every checkout in the snapshot
 * (the superproject, each submodule, and each linked worktree). Free of `vscode` imports so
 * the labels and the order are unit-tested. */
import type { Snapshot } from './backend/contracts';
import { linkedName } from './pages/groups';
import { checkoutTags } from './pages/workspaces';

export type RepositoryChoice = {
  checkoutId: string;
  /** What is typed to find it: the repository's path, or `.` for the superproject. */
  label: string;
  /** The branch the checkout is on, and "worktree" for a linked worktree. */
  description: string;
};

export function repositoryChoices(snapshot: Snapshot | null | undefined): RepositoryChoice[] {
  if (!snapshot) return [];
  const tags = checkoutTags(snapshot);
  return snapshot.repositories.flatMap((repo) => repo.checkouts.map((checkout): RepositoryChoice => {
    const branch = checkout.branch.state === 'exact' ? checkout.branch.value : '';
    const worktree = linkedName({ kind: checkout.kind, label: tags.get(checkout.id)?.tag ?? checkout.label });
    return {
      checkoutId: checkout.id,
      label: repo.relativePath,
      description: [branch, worktree].filter(Boolean).join(' · '),
    };
  }));
}

/** The branch names a commit's refs name, for Copy Branch Name: its local branches, or, when
 * none is local, the remote-tracking ones without the remote prefix. HEAD and tags are left out. */
export function branchNames(refs: readonly string[]): string[] {
  const local = refs.filter((ref) => ref.startsWith('refs/heads/')).map((ref) => ref.slice('refs/heads/'.length));
  if (local.length) return [...new Set(local)];
  return [...new Set(refs
    .filter((ref) => ref.startsWith('refs/remotes/') && !ref.endsWith('/HEAD'))
    .map((ref) => ref.slice('refs/remotes/'.length)))];
}
