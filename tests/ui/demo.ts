// A made-up product for screenshots (`?fixture=demo`): every name, commit and author is invented.
import type { Checkout, Commit, History, LooseBranch, Removal, Repository, Snapshot } from '../../src/backend/contracts';
import type { GitHubView } from '../../src/github';
import type { DetailsMessageEntry, HistoryMessageEntry } from '../../src/protocol';
import type { VisibleHistory } from '../../src/pages/model';
import { checkout, removal } from './fixtures';

const ROOT = '/demo/harbor';
const now = () => Math.floor(Date.now() / 1000);
const oid = (seed: string) => {
  let hash = 2166136261;
  let out = '';
  while (out.length < 40) {
    for (const char of `${seed}${out.length}`) hash = Math.imul(hash ^ char.charCodeAt(0), 16777619) >>> 0;
    out += hash.toString(16).padStart(8, '0');
  }
  return out.slice(0, 40);
};
const exact = <T>(value: T) => ({ state: 'exact' as const, value });
const AUTHORS = ['Mina Chen', 'Theo Park', 'Sam Rivera', 'Noor Haddad'];

type Linked = { repo: string; folder: string; branch: string; hours: number; dirty?: number; ahead?: number; unpushed?: boolean; lose?: Partial<Removal> };
const LINKED: Linked[] = [
  { repo: '.', folder: 'checkout-redesign', branch: 'feat/checkout-redesign', hours: 3 },
  { repo: 'api', folder: 'checkout-redesign', branch: 'feat/checkout-redesign', hours: 1, dirty: 4, ahead: 3 },
  { repo: 'web', folder: 'checkout-redesign', branch: 'feat/checkout-redesign', hours: 2, ahead: 6, unpushed: true },
  { repo: 'sdk', folder: 'checkout-redesign', branch: 'feat/checkout-redesign', hours: 26 },
  { repo: 'api', folder: 'rate-limits', branch: 'feat/rate-limits', hours: 5, ahead: 2 },
  { repo: 'infra', folder: 'rate-limits', branch: 'feat/rate-limits', hours: 20, ahead: 1, unpushed: true },
  { repo: 'web', folder: 'dark-mode', branch: 'feat/dark-mode', hours: 50 },
  { repo: 'mobile', folder: 'dark-mode', branch: 'feat/dark-mode', hours: 52 },
];
const REPOS: [path: string, hours: number][] = [['.', 2], ['api', 4], ['web', 6], ['mobile', 30], ['sdk', 72], ['infra', 45], ['docs', 120]];
const LOOSE: Record<string, [name: string, merged: boolean][]> = {
  docs: [['docs/onboarding-guide', false], ['docs/api-errors', true]],
  sdk: [['chore/bump-dependencies', false], ['fix/retry-jitter', true]],
};

const counts = (ahead: number, behind = 0) => exact({ ref: 'refs/remotes/origin/develop', oid: oid('base'), ahead, behind });

function demoCheckout(repo: string, linked?: Linked): Checkout {
  const hours = linked?.hours ?? REPOS.find(([path]) => path === repo)![1];
  const head = oid(`${repo}/${linked?.folder ?? 'main'}`);
  const dirty = linked?.dirty ?? (repo === 'web' && !linked ? 2 : 0);
  const unpushed = linked?.unpushed ?? false;
  const where = `${ROOT}${linked ? `/.worktrees/${linked.folder}` : ''}${repo === '.' ? '' : `/${repo}`}`;
  return {
    ...checkout(repo, linked ? 'worktree' : 'main'),
    id: linked ? `${repo}#worktree/${linked.folder}` : `${repo}#main`,
    label: linked ? linked.folder : 'main', path: where,
    branch: exact(linked?.branch ?? 'develop'), head: exact(head), headTime: exact(now() - hours * 3600),
    status: exact({ staged: dirty ? 1 : 0, modified: dirty, untracked: 0, conflicts: 0 }),
    upstream: counts(unpushed ? (linked?.ahead ?? 0) : 0, repo === 'api' && !linked ? 2 : 0),
    base: counts(linked?.ahead ?? 0, linked ? 3 : 0),
    mismatch: exact(!!linked), pointerCounts: exact({ ahead: linked?.ahead ?? 0, behind: 0 }),
    unpushed: exact({ warning: unpushed, count: unpushed ? linked!.ahead! : 0, recent: [], more: 0 }),
    pullRequests: exact({ scanned: 30, recent: repo === '.' ? [] : [{ number: 210 + repo.length, subject: `Merge pull request from ${repo}`, oid: oid(`${repo}/merge`), time: now() - hours * 3600 }] }),
    web: { host: 'github.com', owner: 'harbor-demo', name: repo === '.' ? 'harbor' : repo },
    ...(linked ? { removal: { ...removal(), headOnRemote: !unpushed, ...linked.lose } } : {}),
  };
}

export function demoSnapshot(): Snapshot {
  const repositories: Repository[] = REPOS.map(([path]) => ({
    id: path, parentId: path === '.' ? null : '.', relativePath: path, parentCommit: path === '.' ? null : oid('root'),
    pointer: path === '.' ? null : exact({ oid: oid(`${path}/main`), subject: `bump ${path}`, date: new Date(Date.now() - 7_200_000).toISOString(), ancestor: exact(path !== 'mobile') }),
    checkouts: [demoCheckout(path), ...LINKED.filter((l) => l.repo === path).map((l) => demoCheckout(path, l))],
    issues: [],
    ...(LOOSE[path] ? { looseBranches: LOOSE[path].map(([name, merged]): LooseBranch => ({ name, merged, tip: oid(`${path}/${name}`) })) } : {}),
  }));
  return { version: 1, generation: 3, rootId: 'root-1', revision: 'HEAD', resolvedRevision: oid('root'), takenAt: new Date().toISOString(), repositories, localOnly: true };
}

const SUBJECTS: Record<string, string[]> = {
  '.': ['bump api and web pointers', 'ci: cache the build matrix', 'bump sdk to 2.4', 'docs: release checklist', 'bump infra pointer'],
  api: ['feat: idempotency keys for payments', 'fix: retry only safe requests', 'refactor: split the order service', 'test: cover expired sessions', 'perf: index orders by customer', 'feat: webhook signatures'],
  web: ['feat: one-page checkout', 'fix: keep the cart across reloads', 'style: tighten the summary card', 'feat: address autocomplete', 'chore: upgrade the router', 'fix: focus order in dialogs'],
  mobile: ['feat: biometric sign-in', 'fix: offline banner flicker', 'chore: bump the SDK', 'feat: order history screen'],
  sdk: ['feat: typed errors', 'fix: retry jitter', 'docs: pagination examples', 'release: 2.4.0'],
  infra: ['feat: rate limit at the edge', 'fix: rotate the signing key', 'chore: pin the base image', 'ops: alert on queue depth'],
  docs: ['docs: webhooks guide', 'docs: local setup', 'fix: broken links', 'docs: error reference'],
};

export function demoHistory(key: VisibleHistory): HistoryMessageEntry {
  const repo = SUBJECTS[key.repoId] ? key.repoId : 'api';
  const linked = LINKED.find((l) => key.checkoutId === `${l.repo}#worktree/${l.folder}`);
  const subjects = SUBJECTS[repo]!;
  const make = (id: string, subject: string, parents: string[], hours: number, refs: string[] = []): Commit => ({
    oid: id, parents, subject, refs, time: now() - hours * 3600, authorTime: now() - hours * 3600,
    author: AUTHORS[(subject.length + hours) % AUTHORS.length]!,
  });
  // Develop: a line with one side branch merged into it.
  const main = Array.from({ length: 14 }, (_, i) => oid(i === 0 ? `${repo}/main` : `${repo}/develop-${i}`));
  const side = [oid(`${repo}/side-1`), oid(`${repo}/side-2`)];
  const commits = main.map((id, i) => make(id, i === 2 ? `Merge pull request #${180 + i} from harbor-demo/${repo}-polish` : subjects[i % subjects.length]!,
    i === main.length - 1 ? [] : i === 2 ? [main[3]!, side[0]!] : [main[i + 1]!], 4 + i * 9,
    i === 0 ? ['refs/heads/develop', 'refs/remotes/origin/develop'] : i === 6 ? ['refs/tags/v2.3.0'] : []));
  commits.splice(3, 0, make(side[0]!, `style: review notes for ${repo}`, [side[1]!], 24), make(side[1]!, subjects[3 % subjects.length]!, [main[4]!], 27));
  if (linked) {
    const ahead = Math.max(linked.ahead ?? 1, 1);
    const own = Array.from({ length: ahead }, (_, i) => oid(i === 0 ? `${repo}/${linked.folder}` : `${repo}/${linked.folder}-${i}`));
    commits.unshift(...own.map((id, i) => make(id, subjects[(i + 1) % subjects.length]!, [own[i + 1] ?? main[0]!], linked.hours + i,
      i === 0 ? [`refs/heads/${linked.branch}`, ...(linked.unpushed ? [] : [`refs/remotes/origin/${linked.branch}`])] : [])));
  }
  const data: History = { version: 1, generation: 3, repoId: key.repoId, checkoutId: key.checkoutId, mode: key.mode, commits,
    pointerOid: key.repoId === '.' ? null : oid(`${repo}/main`), checkoutOid: commits[0]!.oid, boundary: 'complete', frontier: [], continuation: null };
  return { ...key, generation: 3, state: 'ready', history: data, error: null };
}

export function demoGithub(): GitHubView {
  const at = new Date().toISOString();
  const run = (id: number, workflow: string, state: 'success' | 'failure' | 'pending', result: string) =>
    ({ id, workflow, state, result, event: 'pull_request', at, url: `https://github.com/harbor-demo/api/actions/runs/${id}` });
  const pr = (number: number, title: string, checks: 'success' | 'failure', review: 'approved' | 'changesRequested' | null) =>
    ({ number, title, draft: false, checks, review, runs: { passed: checks === 'success' ? 5 : 3, running: 0, failed: checks === 'success' ? 0 : 1, total: checks === 'success' ? 5 : 4, counted: checks === 'success' ? 5 : 4 } });
  // Every checkout was asked about: without this a cell reads as still loading.
  const all = demoSnapshot().repositories.flatMap((r) => r.checkouts);
  const none = Object.fromEntries(all.map((c) => [c.id, null]));
  const quiet = Object.fromEntries(all.map((c) => [c.id, { branch: c.branch.state === 'exact' ? c.branch.value : '', error: null, runs: [] }]));
  return { status: 'ready', at, error: null, skipped: {},
    byCheckout: { ...none, 'api#worktree/rate-limits': pr(231, 'Rate limit by API key', 'success', 'approved'), 'api#worktree/checkout-redesign': pr(234, 'Idempotent payments', 'failure', 'changesRequested') },
    merged: { ...none, 'web#worktree/dark-mode': { number: 219, title: 'Dark mode', mergedAt: at }, 'mobile#worktree/dark-mode': { number: 88, title: 'Dark mode', mergedAt: at } },
    actions: { ...quiet, 'api#worktree/rate-limits': { branch: 'feat/rate-limits', error: null, runs: [run(1, 'CI', 'success', 'success')] },
      'api#worktree/checkout-redesign': { branch: 'feat/checkout-redesign', error: null, runs: [run(2, 'CI', 'failure', 'failure')] },
      'api#main': { branch: 'develop', error: null, runs: [run(3, 'CI', 'success', 'success')] } } };
}

export function demoDetails(key: { repoId: string; checkoutId: string; oid: string }): DetailsMessageEntry {
  const commit = demoHistory({ repoId: key.repoId, checkoutId: key.checkoutId, mode: 'recent', count: 300, radius: 5 }).history!
    .commits.find((c) => c.oid === key.oid)!;
  const who = (name: string) => ({ name, email: `${name.split(' ')[0]!.toLowerCase()}@harbor.example`, time: commit.time, offset: 0 });
  const file = (path: string, change: 'added' | 'modified' | 'deleted', additions: number, deletions: number) =>
    ({ path, change, entry: 'file' as const, additions, deletions, binary: false });
  return { ...key, generation: 3, state: 'ready', error: null, details: {
    version: 1, generation: 3, repoId: key.repoId, checkoutId: key.checkoutId, oid: key.oid, parents: commit.parents,
    author: who(commit.author), committer: who(commit.author),
    message: `${commit.subject}\n\nKeeps the summary readable on narrow screens and moves the total next to\nthe pay button, so it stays in view while the address is filled in.`,
    comparedTo: commit.parents[0] ?? null, filesTruncated: false,
    files: [file('src/checkout/SummaryCard.tsx', 'modified', 48, 21), file('src/checkout/PayButton.tsx', 'modified', 12, 4),
      file('src/checkout/useCartTotal.ts', 'added', 36, 0), file('src/styles/checkout.css', 'modified', 19, 33),
      file('tests/summary-card.spec.ts', 'added', 57, 0)],
  } };
}
