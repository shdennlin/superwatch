import { expect, test } from 'bun:test';
import { gitServes, sideUriFor } from '../src/gitdiff';

const oid = 'a'.repeat(40);
const fallback = (o: string | null) => `superwatch-git:${o ?? 'empty'}`;

test('a side the Git extension can serve is its git: URI', () => {
  expect(sideUriFor(oid, { git: (o) => `git:${o}`, fallback })).toBe(`git:${oid}`);
});

test('an absent side is always the empty read-only document, never a git: URI', () => {
  expect(sideUriFor(null, { git: () => 'git:never', fallback })).toBe('superwatch-git:empty');
});

test('without the Git extension, or when it declines the side, the read-only document is used', () => {
  expect(sideUriFor(oid, { git: null, fallback })).toBe(`superwatch-git:${oid}`);
  expect(sideUriFor(oid, { git: () => null, fallback })).toBe(`superwatch-git:${oid}`);
});

test('a submodule is never a git: document, so its side falls back to the read-only one', () => {
  // The extension passes `gitServes(entry) ? …: null`; toGitUri itself never returns null.
  const choice = (entry: 'file' | 'link' | 'submodule') => ({
    git: gitServes(entry) ? (o: string) => `git:${o}` : null,
    fallback,
  });
  expect(gitServes('submodule')).toBe(false);
  expect(gitServes('file')).toBe(true);
  expect(gitServes('link')).toBe(true);
  expect(sideUriFor(oid, choice('submodule'))).toBe(`superwatch-git:${oid}`);
  expect(sideUriFor(oid, choice('file'))).toBe(`git:${oid}`);
});
