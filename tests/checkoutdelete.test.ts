import { expect, test } from 'bun:test';
import { planWorktreeDelete, type DeleteInput } from '../src/checkoutdelete';

const base: DeleteInput = {
  kind: 'worktree', locked: false, dirty: 0, branch: 'feat/x', branchKind: 'other', unmerged: 0, alsoBranch: false,
};

test('a clean worktree deletes without a warning or force', () => {
  expect(planWorktreeDelete(base)).toEqual({ ok: true, warnings: [], force: false, forceBranch: false });
});

test('the main checkout is never deleted', () => {
  const plan = planWorktreeDelete({ ...base, kind: 'main' });
  expect(plan.ok).toBe(false);
});

test('a locked worktree is refused', () => {
  expect(planWorktreeDelete({ ...base, locked: true }).ok).toBe(false);
});

test('uncommitted changes warn and force only after confirmation', () => {
  expect(planWorktreeDelete({ ...base, dirty: 1 })).toEqual({
    ok: true, warnings: ['1 uncommitted change in this worktree will be lost.'], force: true, forceBranch: false,
  });
  const plan = planWorktreeDelete({ ...base, dirty: 3 });
  expect(plan.ok && plan.warnings[0]).toBe('3 uncommitted changes in this worktree will be lost.');
});

test('an unmerged branch warns when it is deleted with the worktree', () => {
  const plan = planWorktreeDelete({ ...base, alsoBranch: true, unmerged: 2 });
  expect(plan).toEqual({
    ok: true,
    warnings: ['Branch feat/x is not merged into the base: 2 commits exist only on this branch.'],
    force: false,
    forceBranch: true,
  });
});

test('a branch whose merge state is unknown warns and is not force-deleted', () => {
  const plan = planWorktreeDelete({ ...base, alsoBranch: true, unmerged: null });
  expect(plan.ok && plan.warnings).toEqual(['Superwatch could not check whether feat/x is merged into the base.']);
  expect(plan.ok && plan.forceBranch).toBe(true);
});

test('a merged branch is deleted safely, with no warning', () => {
  expect(planWorktreeDelete({ ...base, alsoBranch: true, unmerged: 0 })).toEqual({
    ok: true, warnings: [], force: false, forceBranch: false,
  });
});

test('integration and main branches are never deleted', () => {
  expect(planWorktreeDelete({ ...base, alsoBranch: true, branchKind: 'integration' }).ok).toBe(false);
  expect(planWorktreeDelete({ ...base, alsoBranch: true, branchKind: 'main' }).ok).toBe(false);
});

test('a detached worktree has no branch to delete', () => {
  expect(planWorktreeDelete({ ...base, alsoBranch: true, branch: null }).ok).toBe(false);
});

import { localBranchNames, planBranchDelete } from '../src/checkoutdelete';

test('only local branch refs are offered for deletion', () => {
  expect(localBranchNames(['refs/heads/feat/a', 'refs/remotes/origin/feat/a', 'refs/heads/feat/a', 'refs/tags/v1']))
    .toEqual(['feat/a']);
  expect(localBranchNames(['refs/remotes/origin/main'])).toEqual([]);
});

test('a branch delete refuses integration, main and checked-out branches', () => {
  expect(planBranchDelete({ name: 'develop', kind: 'integration', checkedOutIn: [], merged: true }).ok).toBe(false);
  expect(planBranchDelete({ name: 'main', kind: 'main', checkedOutIn: [], merged: true }).ok).toBe(false);
  const busy = planBranchDelete({ name: 'feat/x', kind: 'other', checkedOutIn: ['wt-a'], merged: true });
  expect(busy.ok).toBe(false);
});

test('a merged branch deletes safely; unmerged or unknown warns and force-deletes after confirmation', () => {
  expect(planBranchDelete({ name: 'feat/x', kind: 'other', checkedOutIn: [], merged: true }))
    .toEqual({ ok: true, warnings: [], force: false, forceBranch: false });
  const unmerged = planBranchDelete({ name: 'feat/x', kind: 'other', checkedOutIn: [], merged: false });
  expect(unmerged.ok && unmerged.warnings[0]).toMatch(/not merged/);
  expect(unmerged.ok && unmerged.force).toBe(true);
  const unknown = planBranchDelete({ name: 'feat/x', kind: 'other', checkedOutIn: [], merged: null });
  expect(unknown.ok && unknown.warnings[0]).toMatch(/could not check/);
});
