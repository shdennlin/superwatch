import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_BRANCH_GROUPS } from '../src/branches';
import { placeLooseBranches } from '../src/features';

const repo = (id: string, ...branches: [string, boolean][]) =>
  ({ id, relativePath: id, checkouts: [], looseBranches: branches.map(([name, merged]) => ({ name, merged, tip: 'abc' })) }) as never;

test('branches without a worktree join the feature that names them; merged ones are only counted', () => {
  const repos = [repo('a', ['feat/journal', false], ['acme-7-x', false], ['old', true], ['develop', false]), repo('b', ['spike', false])];
  const features = [{ key: 'journal', keys: ['journal'] }, { key: 'acme-7', keys: ['acme-7'] }];
  const { byFeature, rest, merged } = placeLooseBranches(repos, features, DEFAULT_BRANCH_GROUPS, 'acme-\\d+');
  const names = (list: { repo: { relativePath: string }; name: string }[]) => list.map((l) => `${l.repo.relativePath}:${l.name}`);
  assert.deepEqual([...byFeature].map(([key, list]) => [key, names(list)]), [['journal', ['a:feat/journal']], ['acme-7', ['a:acme-7-x']]]);
  assert.deepEqual(names(rest), ['b:spike'], 'an integration branch is never listed');
  assert.equal(merged, 1);
});
