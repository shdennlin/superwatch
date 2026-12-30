// Synthetic, contract-shaped fixtures generated locally (no real repository data).
import type { Checkout, Commit, Field, Repository, Snapshot } from '../../src/backend/contracts';

const oid = (seed: number) => seed.toString(16).padStart(40, '0');
const exact = <T>(value: T): Field<T> => ({ state: 'exact', value });
const unavailable = <T>(reason: 'missingRef' | 'uninitialized' | 'unsupported' | 'detached', message: string): Field<T> =>
  ({ state: 'unavailable', reason, message });

function commit(seed: number, subject: string): Commit {
  return { oid: oid(seed), parents: [oid(seed - 1)], time: 1_763_300_000 + seed, subject, refs: [],
    author: 'Ada Lovelace', authorTime: 1_763_300_000 + seed - 30 };
}

/** A linked checkout with nothing to lose. */
export const removal = () => ({ headOnRemote: true, fresh: false, stashes: 0, unpushedBranches: 0, ignored: [] as string[], ignoredCount: 0, patchMerged: false });

export function checkout(repoId: string, kind: 'main' | 'worktree', overrides: Partial<Checkout> = {}): Checkout {
  const id = kind === 'main' ? `${repoId}#main` : `${repoId}#worktree/wt`;
  return {
    id, repoId, label: kind === 'main' ? 'main' : 'wt', kind,
    path: kind === 'main' ? `/fixture/${repoId}` : `/fixture/${repoId}-wt`,
    branch: exact('develop'), head: exact(oid(100)), headTime: exact(1_763_300_000 + 100),
    status: exact({ staged: 0, modified: 0, untracked: 0, conflicts: 0 }),
    upstream: exact({ ref: 'refs/remotes/origin/develop', oid: oid(100), ahead: 0, behind: 0 }),
    base: exact({ ref: 'refs/remotes/origin/develop', oid: oid(100), ahead: 0, behind: 0 }),
    locked: false, prunable: false,
    mismatch: exact(false),
    pointerCounts: exact({ ahead: 0, behind: 0 }),
    unpushed: exact({ warning: false, count: 0, recent: [], more: 0 }),
    pullRequests: exact({ recent: [], scanned: 40 }),
    web: { host: 'github.com', owner: 'example', name: repoId === '.' ? 'superproject' : repoId.split('/').at(-1)! },
    ...(kind === 'worktree' ? { removal: removal() } : {}),
    ...overrides,
  };
}

function repository(path: string, parent: string | null, overrides: Partial<Repository> = {}): Repository {
  return {
    id: path, parentId: parent, relativePath: path, parentCommit: parent ? oid(1) : null,
    pointer: parent ? exact({ oid: oid(100), subject: `${path} recorded`, date: '2026-11-16T12:00:00Z', ancestor: exact(true) }) : null,
    checkouts: [checkout(path, 'main')],
    issues: [],
    ...overrides,
  };
}

export function twelveRepositories(): Snapshot {
  const repositories: Repository[] = [
    repository('.', null, { checkouts: [checkout('.', 'main', { mismatch: unavailable('unsupported', 'not applicable: the root has no recorded pointer'), pointerCounts: unavailable('unsupported', 'not applicable: the root has no recorded pointer'), unpushed: unavailable('unsupported', 'not applicable: the root has no recorded pointer') })] }),
  ];
  for (let i = 1; i <= 12; i++) {
    const name = `m${String(i).padStart(2, '0')}`;
    const path = i <= 6 ? `services/${name}` : `tools/${name}`;
    let repo = repository(path, '.');
    if (i === 1) {
      repo.pointer = exact({ oid: oid(101), subject: '<img src=x onerror="window.__xss=1">Fix <b>parser</b>', date: '2026-11-16T12:00:00Z', ancestor: exact(true) });
    }
    if (i === 2) repo.checkouts.push(checkout(path, 'worktree', { branch: exact('wt') }));
    if (i === 4) {
      const recent = [7, 6, 5, 4, 3].map((n) => commit(200 + n, `feature work ${n}`));
      repo.checkouts = [checkout(path, 'main', {
        branch: exact('feature'), mismatch: exact(true), head: exact(oid(207)),
        pointerCounts: { state: 'incomplete', reason: 'shallow', message: 'history is shallow' },
        base: exact({ ref: 'refs/remotes/origin/develop', oid: oid(150), ahead: 7, behind: 1 }),
        upstream: unavailable('missingRef', 'no upstream configured'),
        unpushed: exact({ warning: true, count: 7, recent, more: 2 }),
        pullRequests: exact({ scanned: 12, recent: [
          { number: 82, subject: 'Merge pull request #82 from example/<b>chore</b>', oid: oid(150), time: Math.floor(Date.now() / 1000) - 2 * 3600 },
          { number: 79, subject: 'feat: lexer (#79)', oid: oid(149), time: Math.floor(Date.now() / 1000) - 3 * 86400 },
        ] }),
        status: exact({ staged: 3, modified: 15, untracked: 4, conflicts: 0 }),
      })];
      repo.pointer = exact({ oid: oid(150), subject: 'recorded before feature', date: '2026-11-15T08:00:00Z', ancestor: { state: 'incomplete', reason: 'shallow', message: 'history is shallow' } });
    }
    if (i === 5) {
      // A local-only remote: no hosted repository, so pull requests are text, not links.
      repo.checkouts = [checkout(path, 'main', { upstream: unavailable('missingRef', 'no upstream configured'), web: null,
        pullRequests: exact({ scanned: 3, recent: [{ number: 5, subject: 'Merge pull request #5 from x/y', oid: oid(100), time: 0 }] }) })];
    }
    if (i === 6) {
      repo.checkouts = [checkout(path, 'main', { branch: unavailable('detached', 'HEAD is detached') })];
      repo.pointer = exact({ oid: oid(90), subject: 'old pointer', date: '2026-11-01T08:00:00Z', ancestor: exact(false) });
    }
    if (i === 7) {
      // Unpushed, but with an upstream: its counts already say so, so no warning is shown.
      repo.checkouts = [checkout(path, 'main', {
        mismatch: exact(true), head: exact(oid(232)), pointerCounts: exact({ ahead: 3, behind: 1 }),
        upstream: exact({ ref: 'refs/remotes/origin/develop', oid: oid(100), ahead: 2, behind: 0 }),
        base: exact({ ref: 'refs/remotes/origin/develop', oid: oid(100), ahead: 2, behind: 0 }),
        unpushed: exact({ warning: true, count: 2, recent: [commit(232, 'tool work 2'), commit(231, 'tool work 1')], more: 0 }),
      })];
    }
    if (i === 12) {
      repo = repository(path, '.', {
        checkouts: [],
        pointer: unavailable('uninitialized', `pointer ${oid(1)}: checkout missing or not initialized`),
        issues: [{ code: 'uninitialized', message: 'checkout missing or not initialized' }],
      });
    }
    repositories.push(repo);
    if (i === 3) repositories.push(repository('services/m03/script/tools', 'services/m03'));
  }
  return {
    version: 1, generation: 3, rootId: 'root-1', revision: 'HEAD', resolvedRevision: oid(1),
    takenAt: '2026-11-17T01:00:00Z', repositories, localOnly: true,
  };
}

/** The twelve plus a repository on disk that no commit records (untracked or ignored
 * in the root): it has no pointer and no recording commit. */
export function withUnrecorded(): Snapshot {
  const snapshot = twelveRepositories();
  snapshot.repositories.push(repository('vendor/tool', '.', { parentCommit: null, pointer: null }));
  return snapshot;
}

// ---- history fixtures (U4) -----------------------------------------------------
import type { CommitDetails, History, WorkingChanges } from '../../src/backend/contracts';
import type { DetailsMessageEntry, HistoryMessageEntry, WorkingMessageEntry } from '../../src/protocol';
import type { VisibleHistory } from '../../src/pages/model';

const AUTHORS = ['Ada Lovelace', 'Grace Hopper', '<b>Linus</b> 托瓦茲'];
const c = (seed: number, subject: string, parents: number[], refs: string[] = []): Commit =>
  ({ oid: oid(seed), parents: parents.map(oid), time: 1_763_300_000 + seed * 60, subject, refs,
    author: AUTHORS[seed % AUTHORS.length], authorTime: 1_763_300_000 + seed * 60 - 30 });

function history(key: VisibleHistory, commits: Commit[], extra: Partial<History> = {}): History {
  return {
    version: 1, generation: 3, repoId: key.repoId, checkoutId: key.checkoutId, mode: key.mode, commits,
    pointerOid: null, checkoutOid: commits[0]?.oid ?? null, boundary: 'complete', frontier: [], continuation: null,
    ...extra,
  };
}

export function historyEntry(key: VisibleHistory, more = false): HistoryMessageEntry {
  const base = { ...key, generation: 3, error: null };
  if (key.repoId === 'services/m05') {
    return { ...base, state: 'error', history: null, error: { code: 'io', message: 'disk went away' } };
  }
  let data: History;
  if (key.repoId === 'services/m04' && key.mode === 'recent') {
    data = history(key, [
      c(300, 'Merge side <script>window.__xss2=1</script>', [301, 310], ['refs/heads/feature', 'refs/remotes/origin/feature']),
      c(301, 'feature 2', [302]),
      c(310, 'side work', [302]),
      c(302, 'feature 1', [303]),
      c(303, 'base', [304], ['refs/remotes/origin/develop', 'refs/tags/v1.0']),
      c(304, 'older', [305]),
      ...(more ? [c(305, 'loaded 1', [306]), c(306, 'loaded 2', [307]), c(307, 'loaded 3', [])] : []),
    ], more ? {} : { boundary: 'scanLimit', frontier: [oid(305)], continuation: 'tok-1' });
  } else if (key.repoId === 'services/m04') {
    // 30 linear commits; the recorded pointer (seed 150) is row 15.
    const seeds = Array.from({ length: 30 }, (_, i) => (i === 15 ? 150 : 400 + i));
    const all = seeds.map((seed, i) => c(seed, `linear ${i}`, i + 1 < seeds.length ? [seeds[i + 1]] : []));
    data = history(key, all.slice(0, 15 + key.radius + 1), { pointerOid: oid(150), checkoutOid: oid(400) });
  } else if (key.repoId === 'services/m06' && key.mode === 'pointer') {
    data = history(key, [], { pointerOid: oid(90), checkoutOid: null, boundary: 'scanLimit', frontier: [oid(499)] });
  } else if (key.repoId === 'tools/m08' && key.mode === 'recent') {
    // One lane for 20 rows, then a four-way merge further down: the deep lanes must not
    // take room from the text while only the top rows are in view.
    const linear = Array.from({ length: 20 }, (_, i) => c(600 + i, `m08 linear ${i}`, [601 + i]));
    data = history(key, [...linear, c(620, 'm08 four-way merge', [621, 630, 640, 650]),
      c(621, 'm08 side a', [660]), c(630, 'm08 side b', [660]), c(640, 'm08 side c', [660]), c(650, 'm08 side d', [660]),
      c(660, 'm08 base', [])]);
  } else if (key.repoId === '.') {
    data = history(key, [c(3, 'root r3', [2]), c(2, 'root r2', [1]), c(1, 'root r1', [])]);
  } else {
    // Like Rust, a pointer-mode history always names its pointer.
    const tip = key.repoId.startsWith('tools/非常') ? LONG_SUBJECT
      : key.repoId === 'services/m01' || key.repoId === 'services/m05' ? 'Merge pull request #82 from example/feature' : `${key.repoId} tip`;
    data = history(key, [c(20, tip, [19], key.repoId.startsWith('tools/非常') ? ['refs/heads/' + 'ブランチ'.repeat(10)]
      // m02's tip is the branch its linked worktree has checked out.
      : key.repoId === 'services/m02' ? ['refs/heads/wt'] : []), c(19, `${key.repoId} parent`, [])],
      key.mode === 'pointer' ? { pointerOid: oid(19) } : {});
  }
  return { ...base, state: 'ready', history: data };
}

/** `?headRow=N`: a linear history whose linked-worktree HEAD (branch `wt`) is row N, so opening the worktree
 * must look for it. 300 rows are loaded first, 500 after Load more. `N < 0`: HEAD is outside the scan.
 * The main checkout's HEAD is always the newest row. */
export function deepHeadEntry(key: VisibleHistory, headRow: number, more = false, rows = 300): HistoryMessageEntry {
  const row = key.checkoutId.includes('#worktree/') ? headRow : 0;
  const commits = Array.from({ length: more ? rows + 200 : rows }, (_, i) =>
    c(5000 + i, `deep ${i}`, [5001 + i], i === headRow ? ['refs/heads/wt'] : i === 0 ? ['refs/heads/top'] : []));
  return { ...key, generation: 3, error: null, state: 'ready', history: history(key, commits, {
    checkoutOid: row < 0 ? null : oid(5000 + row), boundary: 'scanLimit', frontier: [oid(5000 + commits.length)],
    continuation: more ? null : 'tok-deep', ...(key.mode === 'pointer' ? { pointerOid: oid(5010) } : {}) }) };
}

// ---- U8 variants ---------------------------------------------------------------
export const LONG_PATH = 'tools/非常に長いリポジトリ名-with-a-very-long-unicode-name-🚀-and-more-segments';
export const LONG_SUBJECT = '修正: 一個非常非常長的提交訊息，包含 emoji 🎉 和 <b>markup</b>，用來測試截斷與無障礙名稱'.repeat(3);

/** The twelve-repository snapshot where `feat/shared` is checked out in m03 and (as a worktree) m02, and `fix/shared` in m05;
 * m08 has a branch of its own. */
export function sharedFeature(): Snapshot {
  const snapshot = twelveRepositories();
  const on = (id: string, branch: string, kind: 'main' | 'worktree') => {
    const c = snapshot.repositories.find((r) => r.id === id)!.checkouts.find((x) => x.kind === kind)!;
    c.branch = { state: 'exact', value: branch };
  };
  on('services/m03', 'feat/shared', 'main');
  on('services/m05', 'fix/shared', 'main');
  on('services/m02', 'feat/shared', 'worktree');
  on('tools/m08', 'feat/solo', 'main');
  return snapshot;
}

/** Features by ticket: ACME-240 in m01, m02 (detached, by folder name) and m03 (merged, clean); ACME-210
 * in the root and m04 (whose branch differs); `feat/eval` in m01 and `test/eval` in m03; ACME-230 alone in the
 * root; `fix/cleanup` in tools/m07 merged but with a changed file; `docs/adr-101-x` in m08 and m09. */
export function ticketFeatures(): Snapshot {
  const snapshot = twelveRepositories();
  const add = (id: string, label: string, branch: string | null, overrides: Partial<Checkout> = {}) =>
    snapshot.repositories.find((r) => r.id === id)!.checkouts.push(checkout(id, 'worktree', { id: `${id}#worktree/${label}`, label,
      branch: branch === null ? unavailable('detached', 'HEAD is detached') : exact(branch), ...overrides }));
  add('.', 'super-acme-210', 'feat/acme-210-token');
  add('.', 'super-acme-230', 'fix/acme-230-files');
  add('services/m01', 'm01-acme-240', 'fix/acme-240-gone');
  add('services/m01', 'm01-eval', 'feat/eval');
  add('services/m02', 'm02-acme-240', null);
  add('services/m03', 'm03-acme-240', 'docs/acme-240-rules');
  add('services/m03', 'm03-eval', 'test/eval');
  add('services/m04', 'm04-acme-210', 'fix/acme-210-mask');
  add('tools/m07', 'm07-cleanup', 'fix/cleanup', { status: exact({ staged: 0, modified: 2, untracked: 0, conflicts: 0 }) });
  add('tools/m08', 'm08-adr', 'docs/adr-101-x');
  add('tools/m09', 'm09-adr', 'docs/adr-101-y');
  return snapshot;
}

/** The twelve-repository snapshot with one long Unicode occurrence path. */
export function longNames(): Snapshot {
  const snapshot = twelveRepositories();
  const repo = snapshot.repositories.find((r) => r.id === 'tools/m07')!;
  repo.id = LONG_PATH;
  repo.relativePath = LONG_PATH;
  repo.checkouts = repo.checkouts.map((c) => ({ ...c, id: `${LONG_PATH}#main`, repoId: LONG_PATH,
    branch: { state: 'exact', value: 'feature/ブランチ-名前-'.repeat(4) } }));
  return snapshot;
}

/** VS Code-like theme variables for light, dark and high-contrast checks. */
export const THEMES: Record<string, Record<string, string>> = {
  light: { foreground: '#3b3b3b', 'editor-background': '#ffffff', descriptionForeground: '#6f6f6f', focusBorder: '#005fb8',
    errorForeground: '#c72e2e', 'textLink-foreground': '#005fb8', 'panel-border': '#e5e5e5',
    'editorWarning-foreground': '#8a5a00', 'list-activeSelectionBackground': '#e8e8e8', 'list-activeSelectionForeground': '#000000' },
  dark: { foreground: '#cccccc', 'editor-background': '#1f1f1f', descriptionForeground: '#9d9d9d', focusBorder: '#0078d4',
    errorForeground: '#f85149', 'textLink-foreground': '#4daafc', 'panel-border': '#2b2b2b',
    'editorWarning-foreground': '#cca700', 'list-activeSelectionBackground': '#04395e', 'list-activeSelectionForeground': '#ffffff' },
  hc: { foreground: '#ffffff', 'editor-background': '#000000', descriptionForeground: '#ffffff', focusBorder: '#f38518',
    errorForeground: '#f48771', 'textLink-foreground': '#21a6ff', 'panel-border': '#6fc3df',
    'editorWarning-foreground': '#ffd700', 'list-activeSelectionBackground': '#000000', 'list-activeSelectionForeground': '#ffffff' },
};

/** Commit details as the host would send them; `services/m05` fails, others list files. */
export function detailsEntry(key: { repoId: string; checkoutId: string; oid: string }): DetailsMessageEntry {
  const base = { ...key, generation: 3 };
  if (key.repoId === 'services/m05') {
    return { ...base, state: 'error', details: null, error: { code: 'missingObject', message: 'tree is missing' } };
  }
  const details: CommitDetails = {
    version: 1, generation: 3, repoId: key.repoId, checkoutId: key.checkoutId, oid: key.oid,
    parents: [oid(302)],
    author: { name: 'Grace Hopper', email: 'grace@example.invalid', time: 1_763_300_000, offset: 28_800 },
    committer: { name: 'Ada Lovelace', email: 'ada@example.invalid', time: 1_763_300_060, offset: 0 },
    message: 'feature 2\n\nBody explains <b>why</b>; markup stays text.\nSecond line follows 000000000000000000000000000000000000012e (#79), not deadbeefcafe.',
    comparedTo: oid(302),
    files: [
      { path: 'assets/logo.png', change: 'modified', entry: 'file', additions: null, deletions: null, binary: true },
      { path: 'src/parser/<img src=x onerror="window.__xss3=1">lexer.rs', change: 'modified', entry: 'file', additions: 40, deletions: 8, binary: false },
      { path: 'src/parser/tokens.rs', change: 'added', entry: 'file', additions: 112, deletions: 0, binary: false },
      { path: 'tests/fixtures/tool_bindings/host_scan/old.json', change: 'deleted', entry: 'file', additions: 0, deletions: 71, binary: false },
      { path: 'vendor/mod', change: 'modified', entry: 'submodule', additions: null, deletions: null, binary: false },
    ],
    filesTruncated: false,
  };
  return { ...base, state: 'ready', details, error: null };
}

/** Uncommitted changes as the host would send them (services/m05 fails). */
export function workingEntry(key: { repoId: string; checkoutId: string; generation: number }): WorkingMessageEntry {
  if (key.repoId === 'services/m05') {
    return { ...key, state: 'error', changes: null, error: { code: 'io', message: 'index is locked' } };
  }
  const changes: WorkingChanges = {
    version: 1, generation: key.generation, repoId: key.repoId, checkoutId: key.checkoutId, head: oid(300), workdir: key.repoId,
    files: [
      { path: 'src/parser/<img src=x onerror="window.__xss4=1">lexer.rs', change: 'modified', entry: 'file', staged: true, unstaged: true },
      { path: 'src/parser/tokens.rs', change: 'modified', entry: 'file', staged: false, unstaged: true },
      { path: 'docs/old.md', change: 'deleted', entry: 'file', staged: true, unstaged: false },
      { path: 'notes/', change: 'untracked', entry: 'file', staged: false, unstaged: true },
      { path: 'scratch.txt', change: 'untracked', entry: 'file', staged: false, unstaged: true },
      { path: 'vendor/child', change: 'modified', entry: 'submodule', staged: false, unstaged: true },
    ],
    truncated: false,
  };
  return { ...key, state: 'ready', changes, error: null };
}

/** A workspace of the size that made reload slow: a root and 23 repositories, each with a
 * 300-commit history (the scale of a real multi-repository workspace). */
export function largeRepositories(): Snapshot {
  const repositories: Repository[] = [repository('.', null, { checkouts: [checkout('.', 'main')] })];
  for (let i = 1; i <= 23; i++) {
    const path = `services/L${String(i).padStart(2, '0')}`;
    repositories.push(repository(path, '.', { checkouts: [checkout(path, 'main')] }));
  }
  return { version: 1, generation: 3, rootId: 'root-1', revision: 'HEAD', resolvedRevision: oid(1),
    takenAt: '2026-11-17T01:00:00Z', repositories, localOnly: true };
}

/** A 300-commit recent history for each repository of `largeRepositories`. */
export function largeHistoryEntry(key: VisibleHistory): HistoryMessageEntry {
  const repo = Number(key.repoId.split('L').pop() ?? '0') || 0;
  const commits = Array.from({ length: 300 }, (_, i) => commit(repo * 1000 + 300 - i, `${key.repoId} change ${300 - i}`));
  return { ...key, generation: 3, error: null, state: 'ready',
    history: history(key, commits, { checkoutOid: commits[0].oid }) };
}
