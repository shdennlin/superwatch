import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Checkout, Snapshot } from '../src/backend/contracts';
import { checkoutTags, cleanupState, cleanupStates, untouchedClone } from '../src/pages/workspaces';

const exact = <T>(value: T) => ({ state: 'exact' as const, value });
const checkout = (id: string, kind: Checkout['kind'], path: string, label: string) =>
  ({ id, kind, path, label }) as Checkout;
const snapshot = (repos: Record<string, Checkout[]>) =>
  ({ repositories: Object.entries(repos).map(([relativePath, checkouts]) => ({ id: relativePath, relativePath, checkouts })) }) as unknown as Snapshot;

test('a linked checkout is named after its folder under .worktrees, not its Git registration', () => {
  const tags = checkoutTags(snapshot({
    '.': [checkout('.#main', 'main', '/r', 'main'), checkout('.#w', 'worktree', '/r/.worktrees/eval-main', 'eval-main')],
    billing: [checkout('c#main', 'main', '/r/billing', 'main'),
      checkout('c7', 'worktree', '/r/.worktrees/review/billing', 'billing7'),
      checkout('ce', 'clone', '/r/.worktrees/eval-main/billing', 'eval-main'),
      checkout('co', 'worktree', '/elsewhere/billing-x', 'billing-x')],
  }));
  assert.equal(tags.has('c#main'), false, 'main checkouts belong to no workspace');
  assert.deepEqual(tags.get('c7'), { name: 'review', tag: 'review' });
  assert.deepEqual(tags.get('ce'), { name: 'eval-main', tag: 'eval-main' });
  assert.deepEqual(tags.get('co'), { name: 'billing-x', tag: 'billing-x', loose: true }, 'no worktrees folder: the registration name');
});

test('two checkouts of one repository in one workspace are told apart by their folder', () => {
  const tags = checkoutTags(snapshot({
    billing: [checkout('a', 'worktree', '/r/.worktrees/replay/billing', 'billing5'),
      checkout('b', 'clone', '/r/.worktrees/replay/super/billing', 'super2')],
    '.': [checkout('.#main', 'main', '/r', 'main')],
  }));
  assert.deepEqual([tags.get('a'), tags.get('b')], [{ name: 'replay', tag: 'replay' }, { name: 'replay', tag: 'replay/super' }]);
});

test('only a detached, clean clone with nothing unpushed is untouched', () => {
  const clone = { kind: 'clone', locked: false, branch: { state: 'unavailable', reason: 'detached', message: '' },
    status: exact({ staged: 0, modified: 0, untracked: 0, conflicts: 0 }),
    unpushed: exact({ warning: false, count: 0, recent: [], more: 0 }) } as unknown as Checkout;
  assert.equal(untouchedClone(clone), true);
  assert.equal(untouchedClone({ ...clone, kind: 'worktree' }), false);
  assert.equal(untouchedClone({ ...clone, branch: exact('fix/x') }), false);
  assert.equal(untouchedClone({ ...clone, status: exact({ staged: 0, modified: 1, untracked: 0, conflicts: 0 }) }), false);
  assert.equal(untouchedClone({ ...clone, unpushed: exact({ warning: true, count: 1, recent: [], more: 0 }) }), false);
  assert.equal(untouchedClone({ ...clone, unpushed: { state: 'unavailable', reason: 'shallow', message: '' } as never }), false, 'unknown is shown');
});

const clear = { headOnRemote: true, fresh: false, stashes: 0, unpushedBranches: 0, ignored: [], ignoredCount: 0, patchMerged: false };
const linked = (change: Partial<Record<string, unknown>> = {}, removal: Partial<typeof clear> = {}) => ({ id: 'c', kind: 'worktree', locked: false,
  branch: exact('fix/x'), status: exact({ staged: 0, modified: 0, untracked: 0, conflicts: 0 }),
  base: exact({ ahead: 0, behind: 3, ref: 'refs/remotes/origin/develop', oid: '' }),
  removal: { ...clear, ...removal }, ...change }) as unknown as Checkout;
const none = { merged: {}, byCheckout: {} };
const ahead = (n: number) => exact({ ahead: n, behind: 0, ref: '', oid: '' });

test('what stands between a linked checkout and its removal', () => {
  const state = (c: Checkout, github = none) => cleanupState(c, github).state;
  assert.equal(state(linked()), 'ready');
  assert.equal(state(linked({ status: exact({ staged: 0, modified: 2, untracked: 0, conflicts: 0 }) })), 'uncommitted');
  assert.equal(state(linked({ base: ahead(2) }, { headOnRemote: false })), 'unpushed');
  assert.equal(state(linked({ base: ahead(2) }, { headOnRemote: false, patchMerged: true })), 'unpushed', 'the script holds it too');
  assert.equal(state(linked({ base: ahead(2) })), 'unmerged');
  assert.equal(state(linked({ base: ahead(2) }, { patchMerged: true })), 'ready');
  assert.equal(state(linked({ locked: true })), 'locked');
  assert.equal(state(linked({ base: { state: 'unavailable' } })), 'unknown');
  assert.equal(state(linked({ removal: undefined })), 'unknown', 'a missing reading is never safe');
  assert.equal(state(linked({ base: ahead(2) }), { merged: { c: { number: 7 } }, byCheckout: {} } as never), 'merged-check');
});

test('a new worktree, a stash, a clone\'s other branches and ignored files each hold it', () => {
  const state = (removal: Partial<typeof clear>, change = {}) => cleanupState(linked(change, removal), none);
  assert.equal(state({ fresh: true }).label, 'no commits yet');
  assert.equal(state({ fresh: true }, { branch: { state: 'unavailable' } }).label, 'detached, check');
  assert.equal(state({ stashes: 1 }).state, 'stash');
  assert.equal(state({ unpushedBranches: 2 }).state, 'unpushed');
  const ignored = state({ ignored: ['notes.md'], ignoredCount: 3 });
  assert.equal(ignored.state, 'ignored');
  assert.match(ignored.detail, /notes\.md and 2 more/);
});

test('a worktree holding an unfinished clone is no readier than it', () => {
  const clone = linked({ id: 'k', kind: 'clone', path: '/r/.worktrees/e/core' }, { stashes: 1 });
  const holder = linked({ id: 'h', path: '/r/.worktrees/e' });
  const states = cleanupStates(snapshot({ '.': [holder], core: [clone] }), none);
  assert.equal(states.get('h')!.state, 'holds');
  assert.equal(states.get('k')!.state, 'stash');
});
