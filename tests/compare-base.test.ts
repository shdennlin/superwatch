import assert from 'node:assert/strict';
import { test } from 'node:test';
import { baseChoices, checkoutOfBranch } from '../src/compare-base';

test('integration branches come first, in the user order, then the other branches sorted', () => {
  const choices = baseChoices(['feat/b', 'main', 'develop', 'feat/a'], ['develop', 'trunk'], 'feat/x');
  assert.deepEqual(choices, ['develop', 'trunk', 'feat/a', 'feat/b', 'main']);
});

test('the branch being compared is never offered, even when it is an integration branch', () => {
  assert.deepEqual(baseChoices(['develop', 'feat/a'], ['develop'], 'develop'), ['feat/a']);
  assert.deepEqual(baseChoices(['feat/x', 'feat/a'], ['develop'], 'feat/x'), ['develop', 'feat/a']);
});

test('duplicates and empty names are dropped', () => {
  assert.deepEqual(baseChoices(['', 'feat/a', 'feat/a'], ['develop', 'develop', ''], 'feat/x'), ['develop', 'feat/a']);
});

test('a branch resolves to the checkout that has it checked out; the main checkout wins; none is null', () => {
  const checkouts = [
    { id: 'wt', kind: 'worktree', branch: { state: 'exact', value: 'feat/x' } },
    { id: 'main', kind: 'main', branch: { state: 'exact', value: 'feat/x' } },
    { id: 'detached', kind: 'worktree', branch: { state: 'unavailable' } },
  ];
  assert.equal(checkoutOfBranch(checkouts, 'feat/x'), 'main');
  assert.equal(checkoutOfBranch(checkouts.slice(0, 1), 'feat/x'), 'wt');
  assert.equal(checkoutOfBranch(checkouts, 'feat/y'), null);
});
