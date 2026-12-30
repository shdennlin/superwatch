import assert from 'node:assert/strict';
import { test } from 'node:test';
import { planWorktreeDelete } from '../src/checkoutdelete';
import { checkoutOfBranch } from '../src/compare-base';
import { linkedName, selectorLabel, selectorName } from '../src/pages/groups';

test('an independent clone has its own name in pages and groups, apart from a worktree of the same name', () => {
  assert.equal(selectorName({ kind: 'main', label: 'main' }), null);
  assert.equal(selectorName({ kind: 'worktree', label: 'eval' }), 'eval');
  assert.equal(selectorName({ kind: 'clone', label: 'eval' }), 'clone:eval');
  assert.equal(linkedName({ kind: 'clone', label: 'eval' }), 'clone in eval');
  assert.equal(selectorLabel('billing', 'clone:eval'), 'billing · clone in eval');
});

test('a clone is never deleted as a worktree', () => {
  const plan = planWorktreeDelete({ kind: 'clone', locked: false, dirty: 0, branch: 'fix/x', branchKind: 'other', unmerged: 1, alsoBranch: false });
  assert.equal(plan.ok, false);
  assert.match(!plan.ok ? plan.reason : '', /independent clone/);
});

test('a branch of the repository is not the branch of the same name in a clone', () => {
  const branch = { state: 'exact', value: 'fix/x' };
  assert.equal(checkoutOfBranch([{ id: 'r#clone/eval', kind: 'clone', branch }], 'fix/x'), null);
});
