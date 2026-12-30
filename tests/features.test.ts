import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_BRANCH_GROUPS } from '../src/branches';
import { DEFAULT_TICKET_PATTERN, FEATURE_COLORS, featureColor, featureName, featuresOf, groupByFeature, probablyDone, ticketFinder, ticketSetting } from '../src/features';

type Co = { branch: { state: 'exact'; value: string } | { state: 'unavailable' } };
const repo = (id: string, ...branches: (string | null)[]) => ({
  id,
  checkouts: branches.map((b): Co => ({ branch: b === null ? { state: 'unavailable' } : { state: 'exact', value: b } })),
});
const snap = (...repositories: ReturnType<typeof repo>[]) => ({ repositories }) as never;

test('a branch checked out in two repositories is a feature; one repository is not', () => {
  const features = featuresOf(snap(repo('a', 'feat/x'), repo('b', 'feat/x'), repo('c', 'feat/y')), DEFAULT_BRANCH_GROUPS);
  assert.deepEqual([...features.keys()], ['x']);
  assert.equal(features.get('x')?.repos, 2);
});

test('main and integration branches and detached HEAD are never a feature', () => {
  const features = featuresOf(snap(repo('a', 'develop', 'main', null), repo('b', 'develop', 'main', null)), DEFAULT_BRANCH_GROUPS);
  assert.equal(features.size, 0);
  // The user's own integration list counts too.
  const custom = featuresOf(snap(repo('a', 'trunk'), repo('b', 'trunk')), { integration: ['trunk'], main: ['main'] });
  assert.equal(custom.size, 0);
});

test('worktrees of one repository count once', () => {
  const features = featuresOf(snap(repo('a', 'feat/x', 'feat/x'), repo('b', 'feat/x'), repo('c', 'feat/z', 'feat/z')), DEFAULT_BRANCH_GROUPS);
  assert.equal(features.get('x')?.repos, 2);
  assert.equal(features.has('z'), false);
});

test('the colour depends on the name alone and stays within the palette', () => {
  const names = ['feat/a', 'feat/b', 'fix/c', 'docs/acme-220', 'x'];
  for (const n of names) {
    assert.equal(featureColor(n), featureColor(n));
    assert.ok(featureColor(n) >= 0 && featureColor(n) < FEATURE_COLORS);
  }
});

// ---- Group by Feature ----------------------------------------------------------

type Over = { id?: string; kind?: 'main' | 'worktree'; label?: string; locked?: boolean; dirty?: number; ahead?: number };
const co = (id: string, branch: string | null, over: Over = {}) => ({
  id, kind: over.kind ?? 'worktree', label: over.label ?? id, locked: over.locked ?? false,
  branch: branch === null ? { state: 'unavailable' } : { state: 'exact', value: branch },
  status: { state: 'exact', value: { staged: 0, modified: over.dirty ?? 0, untracked: 0, conflicts: 0 } },
  base: { state: 'exact', value: { ahead: over.ahead ?? 0, behind: 3 } },
  removal: { headOnRemote: true, fresh: false, stashes: 0, unpushedBranches: 0, ignored: [], ignoredCount: 0, patchMerged: false },
}) as never;
const main = (id: string, branch: string | null = 'develop') => co(id, branch, { kind: 'main', label: 'main' });
const rp = (id: string, ...checkouts: never[]) => ({ id, checkouts }) as never;
const hub = (merged: string[] = [], open: string[] = []) => ({
  merged: Object.fromEntries(merged.map((id) => [id, { number: 1, title: '', mergedAt: '' }])),
  byCheckout: Object.fromEntries(open.map((id) => [id, { number: 2 }])),
}) as never;
const ids = (members: { repo: { id: string }; checkout?: { id: string } }[]) => members.map((m) => m.checkout?.id ?? m.repo.id);

test('a ticket is a whole word in the branch, else in a worktree folder name', () => {
  const find = ticketFinder('acme-\\d+');
  assert.equal(find(co('w', 'fix/ACME-240-gone')), 'acme-240');
  assert.equal(find(co('w', null, { label: 'billing-acme-240' })), 'acme-240');
  assert.equal(find(co('w', 'fix/acme-210-x', { label: 'billing-acme-240' })), 'acme-210', 'the branch comes first');
  assert.equal(find(co('w', 'feat/phone-210')), null);
  assert.equal(find(co('w', 'docs/adr-101')), null);
  assert.equal(find(co('m', null, { kind: 'main', label: 'acme-1' })), null, 'only a worktree has a telling folder name');
  assert.equal(ticketFinder('')(co('w', 'acme-240')), null);
  assert.equal(ticketFinder('x*')(co('w', 'acme-240')), null, 'an empty match is no ticket');
});

test('the ticket pattern setting: default, off, and invalid values', () => {
  assert.deepEqual(ticketSetting(undefined), { pattern: DEFAULT_TICKET_PATTERN, problem: null });
  assert.deepEqual(ticketSetting('acme-\\d+'), { pattern: 'acme-\\d+', problem: null });
  assert.deepEqual(ticketSetting(''), { pattern: '', problem: null });
  for (const bad of ['(', 'a)(b', 7, 'x'.repeat(201)]) {
    assert.equal(ticketSetting(bad).pattern, DEFAULT_TICKET_PATTERN);
    assert.match(ticketSetting(bad).problem ?? '', /^superwatch\.ticketPattern /);
  }
});

test('probably done: merged, clean, nothing ahead of the base, a worktree that is not locked', () => {
  assert.equal(probablyDone(co('w', 'x'), hub(['w'])), true);
  assert.equal(probablyDone(co('w', 'x'), hub()), false, 'not merged, or GitHub is off');
  assert.equal(probablyDone(co('w', 'x'), hub(['w'], ['w'])), false, 'a newer pull request is open');
  assert.equal(probablyDone(co('w', 'x', { dirty: 2 }), hub(['w'])), false);
  assert.equal(probablyDone(co('w', 'x', { ahead: 1 }), hub(['w'])), false);
  assert.equal(probablyDone(co('w', 'x', { locked: true }), hub(['w'])), false);
  assert.equal(probablyDone(main('w', 'x'), hub(['w'])), false);
  const unread = { ...(co('w', 'x') as object), status: { state: 'unavailable' } } as never;
  assert.equal(probablyDone(unread, hub(['w'])), false, 'an unread status is not clean');
});

test('checkouts group by ticket, then by shared branch; every checkout is in exactly one place', () => {
  const repos = [
    rp('.', main('.#m'), co('.#210', 'feat/acme-210-token'), co('.#230', 'fix/acme-230-x'), co('.#eval', 'feat/eval'), co('.#clean', 'fix/cleanup')),
    rp('billing', main('c#m', 'fix/queue'), co('c#eval', 'feat/eval'), co('c#210', 'fix/acme-210-mask'), co('c#240', null, { label: 'billing-acme-240' })),
    rp('docs', main('d#m'), co('d#240', 'docs/acme-240-rules'), co('d#1300', 'docs/acme-1300-a')),
    rp('infra', main('i#m'), co('i#1300', 'x/acme-1300-b'), co('i#240', 'x/acme-240')),
    rp('missing'),
  ];
  const { features, done, other } = groupByFeature(repos, DEFAULT_BRANCH_GROUPS, 'acme-\\d+', hub(['.#clean', 'd#240']));
  assert.deepEqual(features.map((f) => [f.key, f.title, f.repos, f.done, ids(f.members)]), [
    ['acme-1300', 'ACME-1300', 2, 0, ['d#1300', 'i#1300']],
    ['acme-240', 'ACME-240', 2, 1, ['c#240', 'i#240']],
    ['acme-210', 'ACME-210', 2, 0, ['.#210', 'c#210']],
    ['eval', 'eval', 2, 0, ['.#eval', 'c#eval']],
  ]);
  assert.deepEqual(ids(done), ['.#clean', 'd#240']);
  // One checkout is no group; the rest keep the order of the tree.
  assert.deepEqual(ids(other), ['.#m', '.#230', 'c#m', 'd#m', 'i#m', 'missing']);
  const all = [...features.flatMap((f) => ids(f.members)), ...ids(done), ...ids(other)];
  assert.equal(new Set(all).size, all.length);
  assert.equal(all.length, 16);
});

test('a feature with one checkout left stays; one with none left goes', () => {
  const repos = [rp('a', co('a1', 'acme-1-a'), co('a2', 'acme-2-a')), rp('b', co('b1', 'acme-1-b'), co('b2', 'acme-2-b'))];
  const { features, done } = groupByFeature(repos, DEFAULT_BRANCH_GROUPS, 'acme-\\d+', hub(['a1', 'b1', 'a2']));
  assert.deepEqual(features.map((f) => [f.key, ids(f.members), f.done]), [['acme-2', ['b2'], 1]]);
  assert.deepEqual(ids(done), ['a1', 'a2', 'b1']);
});

test('branches are compared without the part before the first slash', () => {
  assert.equal(featureName('feat/x', DEFAULT_BRANCH_GROUPS), 'x');
  assert.equal(featureName('x', DEFAULT_BRANCH_GROUPS), 'x');
  assert.equal(featureName('feat/ui/x', DEFAULT_BRANCH_GROUPS), 'ui/x');
  assert.equal(featureName('develop', DEFAULT_BRANCH_GROUPS), null);
  assert.equal(featureName('release/main', { integration: ['release/main'], main: [] }), null, 'a base branch is told by its full name');
  const features = featuresOf(snap(repo('a', 'docs/split'), repo('b', 'chore/split'), repo('c', 'split'), repo('d', 'feat/ui/split')), DEFAULT_BRANCH_GROUPS);
  assert.deepEqual([...features.values()].map((f) => [f.name, f.repos]), [['split', 3]]);
  // Two prefixes in one repository are still one repository.
  assert.equal(featuresOf(snap(repo('a', 'feat/x', 'fix/x')), DEFAULT_BRANCH_GROUPS).size, 0);
});

test('Group by Feature joins prefixes, keeps tickets first, and never takes in develop', () => {
  const repos = [
    rp('docs', main('d#m'), co('d1', 'docs/split'), co('d2', 'feat/develop')),
    rp('infra', main('i#m'), co('i1', 'chore/split'), co('i2', 'fix/develop'), co('i3', 'feat/acme-9-split')),
    rp('web', main('w#m'), co('w3', 'fix/acme-9-other'), co('w4', 'feat/solo'), co('w5', 'fix/solo')),
  ];
  const { features, other } = groupByFeature(repos, DEFAULT_BRANCH_GROUPS, 'acme-\\d+', hub());
  assert.deepEqual(features.map((f) => [f.title, ids(f.members)]), [
    ['ACME-9', ['i3', 'w3']], ['develop', ['d2', 'i2']], ['split', ['d1', 'i1']],
  ]);
  assert.deepEqual(ids(other), ['d#m', 'i#m', 'w#m', 'w4', 'w5']);
});

test('one folder under .worktrees/ joins its checkouts to the feature a branch of theirs names', () => {
  const at = (id: string, branch: string | null, folder: string) => ({ ...co(id, branch) as object, path: `/r/.worktrees/${folder}/${id}` }) as never;
  const repos = [rp('a', at('a1', 'feat/journal', 'x')), rp('b', at('b1', null, 'x'), at('b2', 'fix/journal', 'y')), rp('c', at('c1', null, 'z'))];
  const { features, other, tally } = groupByFeature(repos, DEFAULT_BRANCH_GROUPS, 'acme-\\d+', hub());
  assert.deepEqual(features.map((f) => [f.title, ids(f.members)]), [['journal', ['a1', 'b1', 'b2']]]);
  assert.deepEqual(ids(other), ['c1'], 'a lone one gets no group of its own');
  assert.deepEqual(tally, { total: 2, ready: 2 }, 'but is counted');
});
