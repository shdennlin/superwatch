import assert from 'node:assert/strict';
import { test } from 'node:test';
import { branchGroups, branchKind, DEFAULT_BRANCH_GROUPS, MAX_GROUP_NAMES } from '../src/branches';

test('defaults: develop is integration, main is main, everything else and detached is other', () => {
  const groups = branchGroups(undefined, undefined);
  assert.deepEqual(groups, DEFAULT_BRANCH_GROUPS);
  assert.equal(branchKind('develop', groups), 'integration');
  assert.equal(branchKind('main', groups), 'main');
  assert.equal(branchKind('feature/x', groups), 'other');
  assert.equal(branchKind('Develop', groups), 'other', 'names match exactly');
  assert.equal(branchKind(null, groups), 'other', 'detached HEAD');
});

test('settings replace the defaults; invalid entries are dropped and lists are bounded', () => {
  const groups = branchGroups(['develop', ' trunk ', '', 7, 'develop'], ['main', 'master']);
  assert.deepEqual(groups, { integration: ['develop', 'trunk'], main: ['main', 'master'] });
  assert.equal(branchKind('master', groups), 'main');
  assert.equal(branchKind('trunk', groups), 'integration');
  // A name in both lists is integration; a non-list setting falls back to the default.
  assert.equal(branchKind('main', branchGroups(['main'], ['main'])), 'integration');
  assert.deepEqual(branchGroups('develop', { main: 1 }), DEFAULT_BRANCH_GROUPS);
  assert.deepEqual(branchGroups([], []), { integration: [], main: [] }, 'an empty list means no such branches');
  const many = Array.from({ length: 80 }, (_, i) => `b${i}`);
  assert.equal(branchGroups(many, []).integration.length, MAX_GROUP_NAMES);
  assert.deepEqual(branchGroups(['x'.repeat(256)], []).integration, []);
});
