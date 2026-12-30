import { expect, test } from 'bun:test';
import type { Snapshot } from '../src/backend/contracts';
import { branchNames, repositoryChoices } from '../src/repopick';

const exact = <T>(value: T) => ({ state: 'exact' as const, value });
const checkout = (id: string, kind: 'main' | 'worktree', branch: string | null, label = 'main') => ({
  id, repoId: 'x', label, path: null, kind,
  branch: branch === null ? { state: 'unavailable' as const, reason: 'unknown' as const, message: '' } : exact(branch),
});
const repo = (relativePath: string, checkouts: unknown[]) => ({ id: relativePath, parentId: null, relativePath, checkouts });

test('every checkout is offered: the root, a submodule, and its worktree, labelled by path', () => {
  const snapshot = {
    repositories: [
      repo('.', [checkout('.#main', 'main', 'main')]),
      repo('services/m04', [checkout('services/m04#main', 'main', 'develop'), checkout('services/m04#wt', 'worktree', 'feature', 'wt-1')]),
    ],
  } as unknown as Snapshot;
  expect(repositoryChoices(snapshot)).toEqual([
    { checkoutId: '.#main', label: '.', description: 'main' },
    { checkoutId: 'services/m04#main', label: 'services/m04', description: 'develop' },
    { checkoutId: 'services/m04#wt', label: 'services/m04', description: 'feature · worktree wt-1' },
  ]);
});

test('a branch that cannot be read is left out of the description, not shown as an error', () => {
  const snapshot = { repositories: [repo('core', [checkout('core#main', 'main', null)])] } as unknown as Snapshot;
  expect(repositoryChoices(snapshot)).toEqual([{ checkoutId: 'core#main', label: 'core', description: '' }]);
});

test('no snapshot means nothing to pick', () => {
  expect(repositoryChoices(null)).toEqual([]);
  expect(repositoryChoices(undefined)).toEqual([]);
});

test('Copy Branch Name offers the local branches of a commit, or its remote ones when none is local', () => {
  expect(branchNames(['refs/heads/main', 'refs/remotes/origin/main', 'refs/tags/v1'])).toEqual(['main']);
  expect(branchNames(['refs/heads/a', 'refs/heads/a'])).toEqual(['a']);
  expect(branchNames(['refs/remotes/origin/feature', 'refs/remotes/origin/HEAD'])).toEqual(['origin/feature']);
  expect(branchNames(['refs/tags/v1'])).toEqual([]);
  expect(branchNames([])).toEqual([]);
});
