import { expect, test } from 'bun:test';
import { ago, pullRequestEditorLink, pullRequestNumber, pullRequestToken, pullRequestUrl, repositoryLink, repositoryUrl } from '../src/pulls';
import { twelveRepositories } from './ui/fixtures';

test('merge and squash subjects name their pull request, like the core', () => {
  expect(pullRequestNumber('Merge pull request #82 from Example/chore/x')).toBe(82);
  expect(pullRequestNumber('Merge pull request #7')).toBe(7);
  expect(pullRequestNumber('feat(easm): crawl budget (#123)')).toBe(123);
  expect(pullRequestNumber('feat: x (#9)  ')).toBe(9);
  for (const subject of ['Merge pull request #82x from a/b', 'Merge pull request #82x from a (#5)', "Merge branch 'develop'",
    'fix(#12)', '(#12)', 'chore: bump (#)', 'chore: bump (#0)', 'chore: bump (#1234567890123456)',
    'refs (#12) in the middle', 'Merge pull request #']) {
    expect(pullRequestNumber(subject)).toBeNull();
  }
});

test('the token covers exactly #N for a link', () => {
  const merge = 'Merge pull request #82 from a/b';
  const m = pullRequestToken(merge)!;
  expect(merge.slice(m.start, m.end)).toBe('#82');
  const squash = 'feat: x (#123)';
  const s = pullRequestToken(squash)!;
  expect(squash.slice(s.start, s.end)).toBe('#123');
});

test('pull request pages and ages', () => {
  expect(pullRequestUrl({ host: 'github.com', owner: 'Example', name: 'billing' }, 82)).toBe('https://github.com/Example/billing/pull/82');
  const now = 1_000_000_000_000;
  const at = (age: number) => ago(now / 1000 - age, now);
  expect([at(5), at(120), at(3 * 3600), at(2 * 86400), at(15 * 86400), at(-50)])
    .toEqual(['just now', '2m ago', '3h ago', '2d ago', '2w ago', 'just now']);
});

test('a repository link is built from the hosted remote alone, encoded', () => {
  expect(repositoryUrl({ host: 'github.com', owner: 'Example', name: 'billing' })).toBe('https://github.com/Example/billing');
  expect(repositoryUrl({ host: 'git.example.com', owner: 'a b', name: 'c.d' })).toBe('https://git.example.com/a%20b/c.d');
});

test('a checkout links to its hosted repository; an unknown checkout or one without a remote links nowhere', () => {
  const snapshot = twelveRepositories();
  expect(repositoryLink(snapshot, 'services/m04', 'services/m04#main')).toBe('https://github.com/example/m04');
  expect(repositoryLink(snapshot, 'services/m04', 'services/m04#nope')).toBeNull();
  const noRemote = structuredClone(snapshot);
  noRemote.repositories.find((r) => r.id === 'services/m04')!.checkouts[0].web = null;
  expect(repositoryLink(noRemote, 'services/m04', 'services/m04#main')).toBeNull();
  expect(repositoryLink(null, 'services/m04', 'services/m04#main')).toBeNull();
});

test('a github.com pull request opens in the extension through its URI handler; other hosts do not', () => {
  expect(pullRequestEditorLink({ host: 'github.com', owner: 'Example', name: 'billing' }, 82, 'vscode'))
    .toBe('vscode://GitHub.vscode-pull-request-github/open-pull-request-webview?uri=https%3A%2F%2Fgithub.com%2FExample%2Fbilling%2Fpull%2F82');
  expect(pullRequestEditorLink({ host: 'ghe.example.com', owner: 'a', name: 'b' }, 1, 'vscode')).toBeNull();
});
