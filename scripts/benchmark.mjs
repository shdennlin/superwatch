// Benchmark and differential check of the real addon against the read-only Git CLI.
// Uses disposable fixtures from the make_fixture example; writes a JSON report to
// artifacts/. Requires `bun run build:native` first. Never touches real repositories.
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const addon = createRequire(import.meta.url)(path.join(root, 'native-bin', `${process.platform}-${process.arch}`, 'superwatch.node'));
const SAMPLES = Number(process.env.BENCH_SAMPLES ?? 15);
const LARGE = Number(process.env.BENCH_LARGE_HISTORY ?? 20000);
const scratch = mkdtempSync(path.join(os.tmpdir(), 'superwatch-bench-'));
const report = { date: new Date().toISOString(), environment: {}, fixtures: {}, cold: {}, warm: {}, git: {},
  correctness: [], changes: [], memory: {}, cancellation: {} };

// ---- helpers -------------------------------------------------------------------
const gitEnv = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(scratch, 'none'),
  GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' };
const git = (cwd, ...args) => execFileSync('git', args, { cwd, env: gitEnv, encoding: 'utf8' }).trim();
const gitOk = (cwd, ...args) => spawnSync('git', args, { cwd, env: gitEnv }).status;
const mutate = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=F', '-c', 'user.email=f@e.invalid',
  '-c', 'commit.gpgsign=false', ...args], { cwd, env: gitEnv, encoding: 'utf8' }).trim();

function makeFixture(large = 0) {
  const dir = mkdtempSync(path.join(scratch, 'fixture-'));
  const args = ['run', '-q', '--release', '--manifest-path', path.join(root, 'native/Cargo.toml'), '-p', 'superwatch-core',
    '--example', 'make_fixture', '--', dir, ...(large ? ['--large-history', String(large)] : [])];
  return execFileSync('cargo', args, { encoding: 'utf8' }).trim();
}

const stats = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  const at = (q) => sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)];
  return { samples: sorted.length, min: +sorted[0].toFixed(2), median: +at(0.5).toFixed(2), p95: +at(0.95).toFixed(2) };
};

let ids = 0;
async function call(engine, request) {
  const response = JSON.parse(await addon.request(engine, `b${++ids}`, JSON.stringify(request)));
  if (!response.ok) throw new Error(`${request.op}: ${response.error.code} ${response.error.message}`);
  return response.data;
}
const register = (engine, dir) => call(engine, { version: 1, generation: 0, op: 'registerRoot', path: dir });
const snapshot = (engine, rootId, generation) =>
  call(engine, { version: 1, generation, op: 'snapshot', rootId, revision: 'HEAD', policies: [], deadlineMs: 120_000 });

// ---- Git CLI oracle: the same scope the engine reports --------------------------
function oracle(rootDir) {
  const repos = [];
  const visit = (dir, rel, commit, depth) => {
    repos.push({ rel, dir });
    if (depth >= 5) return;
    const tree = git(dir, 'ls-tree', '-r', commit);
    for (const line of tree.split('\n').filter((l) => l.startsWith('160000'))) {
      const [meta, child] = line.split('\t');
      const pointer = meta.split(' ')[2];
      const childDir = path.join(dir, child);
      const childRel = rel === '.' ? child : `${rel}/${child}`;
      const entry = { rel: childRel, dir: childDir, pointer };
      if (gitOk(childDir, 'rev-parse', '--git-dir') !== 0 || gitOk(childDir, 'cat-file', '-e', `${pointer}^{commit}`) !== 0) {
        repos.push({ ...entry, missing: true });
        continue;
      }
      repos.push(entry);
      const before = repos.length;
      visit(childDir, childRel, pointer, depth + 1);
      repos.splice(before, 1); // visit pushed this repo again
    }
  };
  visit(rootDir, '.', git(rootDir, 'rev-parse', 'HEAD'), 0);
  const result = new Map();
  for (const repo of repos) {
    if (repo.missing) { result.set(repo.rel, { missing: true }); continue; }
    const checkouts = git(repo.dir, 'worktree', 'list', '--porcelain').split('\n\n').filter(Boolean)
      .map((block) => block.split('\n').find((l) => l.startsWith('worktree '))?.slice(9)).filter(Boolean);
    const main = checkouts[0];
    const head = git(main, 'rev-parse', 'HEAD');
    // Not trimmed: the leading space of ` M path` is the index column.
    const porcelain = execFileSync('git', ['status', '--porcelain=v1', '--ignore-submodules=dirty'],
      { cwd: main, env: gitEnv, encoding: 'utf8' });
    const lines = porcelain.split('\n').filter(Boolean);
    const status = {
      staged: lines.some((l) => /^[MADRCT]/.test(l)),
      modified: lines.some((l) => /^.[MDTA]/.test(l)),
      untracked: lines.some((l) => l.startsWith('??')),
      conflicts: lines.some((l) => /^(DD|AA|U.|.U)/.test(l)),
    };
    let base = null;
    if (gitOk(main, 'rev-parse', '-q', '--verify', 'origin/develop') === 0) {
      const [ahead, behind] = git(main, 'rev-list', '--left-right', '--count', 'HEAD...origin/develop').split(/\s+/).map(Number);
      base = { ahead, behind };
    }
    let ancestor = null;
    if (repo.pointer && base) ancestor = gitOk(main, 'merge-base', '--is-ancestor', repo.pointer, 'origin/develop') === 0;
    git(main, 'branch', '-r', '--contains', 'HEAD'); // remote containment, as the unpushed check needs
    for (const extra of checkouts.slice(1)) {
      if (gitOk(extra, 'rev-parse', '--git-dir') === 0) git(extra, 'status', '--porcelain=v1');
    }
    result.set(repo.rel, { head, status, base, ancestor, checkouts: checkouts.length });
  }
  return result;
}

function compare(label, data, expected) {
  const problems = [];
  const repos = new Map(data.repositories.map((r) => [r.relativePath, r]));
  for (const [rel, want] of expected) {
    const repo = repos.get(rel);
    if (!repo) { problems.push(`${rel}: missing from snapshot`); continue; }
    if (want.missing) {
      if (repo.checkouts.length) problems.push(`${rel}: expected unavailable checkout`);
      continue;
    }
    const main = repo.checkouts.find((c) => c.kind === 'main');
    if (main?.head.value !== want.head) problems.push(`${rel}: head ${main?.head.value} vs ${want.head}`);
    // Compare flag by flag: the engine counts files, this oracle only says whether any.
    const flags = ['staged', 'modified', 'untracked', 'conflicts'];
    if (main?.status.state !== 'exact' || flags.some((f) => (main.status.value[f] > 0) !== want.status[f])) {
      problems.push(`${rel}: status ${JSON.stringify(main?.status)} vs ${JSON.stringify(want.status)}`);
    }
    if (want.base && (main?.base.state !== 'exact' || main.base.value.ahead !== want.base.ahead || main.base.value.behind !== want.base.behind)) {
      problems.push(`${rel}: base ${JSON.stringify(main?.base)} vs ${JSON.stringify(want.base)}`);
    }
    if (want.ancestor !== null && repo.pointer?.state === 'exact' && repo.pointer.value.ancestor.state === 'exact'
      && repo.pointer.value.ancestor.value !== want.ancestor) problems.push(`${rel}: ancestor differs`);
    if (repo.checkouts.length !== want.checkouts) problems.push(`${rel}: ${repo.checkouts.length} checkouts vs ${want.checkouts}`);
  }
  if (repos.size !== expected.size) problems.push(`occurrence count ${repos.size} vs ${expected.size}`);
  report.correctness.push({ label, occurrences: expected.size, result: problems.length ? 'FAIL' : 'PASS', problems });
  console.log(`${problems.length ? 'FAIL' : 'PASS'} ${label}${problems.length ? `: ${problems.join('; ')}` : ''}`);
}

// ---- runs ----------------------------------------------------------------------
async function timedSnapshots(rootDir, name) {
  const counts = { commits: 0, refs: 0 };
  for (const rel of oracle(rootDir).keys()) {
    const dir = rel === '.' ? rootDir : path.join(rootDir, rel);
    if (gitOk(dir, 'rev-parse', '--git-dir') !== 0) continue;
    counts.commits += Number(git(dir, 'rev-list', '--all', '--count'));
    counts.refs += git(dir, 'for-each-ref').split('\n').filter(Boolean).length;
  }
  report.fixtures[name] = { path: '<temporary>', occurrences: oracle(rootDir).size, ...counts };

  const cold = [];
  for (let i = 0; i < SAMPLES; i++) {
    const t0 = performance.now();
    const engine = addon.createEngine(JSON.stringify({ version: 1 }));
    const { rootId } = await register(engine, rootDir);
    await snapshot(engine, rootId, 1);
    cold.push(performance.now() - t0);
    await addon.disposeEngine(engine);
  }
  const engine = addon.createEngine(JSON.stringify({ version: 1 }));
  const { rootId } = await register(engine, rootDir);
  await snapshot(engine, rootId, 1);
  const warm = [];
  const rss = [];
  for (let i = 0; i < SAMPLES; i++) {
    const t0 = performance.now();
    await snapshot(engine, rootId, i + 2);
    warm.push(performance.now() - t0);
    rss.push(process.memoryUsage().rss);
  }
  const gitTimes = [];
  for (let i = 0; i < SAMPLES; i++) {
    const t0 = performance.now();
    oracle(rootDir);
    gitTimes.push(performance.now() - t0);
  }
  report.cold[name] = stats(cold);
  report.warm[name] = stats(warm);
  report.git[name] = stats(gitTimes);
  report.memory[name] = { peakRssMiB: +(Math.max(...rss) / 2 ** 20).toFixed(1),
    steadyRssMiB: +(rss.slice(-5).reduce((a, b) => a + b, 0) / 5 / 2 ** 20).toFixed(1) };
  compare(`${name}: initial snapshot vs Git`, await snapshot(engine, rootId, 100), oracle(rootDir));
  return { engine, rootId };
}

try {
  report.environment = {
    os: `${os.type()} ${os.release()} ${os.arch()}`, cpu: os.cpus()[0]?.model, cores: os.cpus().length,
    memoryGiB: +(os.totalmem() / 2 ** 30).toFixed(1), node: process.version,
    rust: execFileSync('rustc', ['--version'], { encoding: 'utf8' }).trim(),
    git: execFileSync('git', ['--version'], { encoding: 'utf8' }).trim(), samples: SAMPLES,
  };
  const normal = makeFixture();
  const { engine, rootId } = await timedSnapshots(normal, 'twelve-modules');

  // External changes between warm queries, each checked against a fresh Git oracle.
  const changes = [
    ['new commit in services/m01', () => mutate(path.join(normal, 'services/m01'), 'commit', '--quiet', '--allow-empty', '-m', 'external')],
    ['staged file in services/m05', () => { writeFileSync(path.join(normal, 'services/m05/new.txt'), 'x\n'); mutate(path.join(normal, 'services/m05'), 'add', 'new.txt'); }],
    ['upstream config + ref in services/m06', () => { const d = path.join(normal, 'services/m06');
      mutate(d, 'remote', 'add', 'origin', 'https://invalid.invalid/offline'); mutate(d, 'config', 'branch.develop.remote', 'origin');
      mutate(d, 'config', 'branch.develop.merge', 'refs/heads/develop'); }],
    ['git gc (pack) in tools/m07', () => mutate(path.join(normal, 'tools/m07'), 'gc', '--quiet')],
    ['moved origin/develop in tools/m09', () => { const d = path.join(normal, 'tools/m09');
      mutate(d, 'commit', '--quiet', '--allow-empty', '-m', 'ahead'); }],
  ];
  let generation = 200;
  for (const [label, change] of changes) {
    change();
    const t0 = performance.now();
    const data = await snapshot(engine, rootId, ++generation);
    report.changes.push({ change: label, warmMs: +(performance.now() - t0).toFixed(2) });
    compare(`after ${label}`, data, oracle(normal));
  }
  await addon.disposeEngine(engine);

  const large = makeFixture(LARGE);
  const largeRun = await timedSnapshots(large, `twelve-modules + ${LARGE}-commit history`);

  // History cancellation latency (large history, full scan). First the uncancelled
  // reference, so a cancelled result proves the request was stopped mid-flight.
  const historyRequest = (generation) => JSON.stringify({ version: 1, generation, op: 'history',
    rootId: largeRun.rootId, repoId: 'tools/m08', checkoutId: 'tools/m08#main', mode: 'recent', count: 2000,
    radius: 5, scanLimit: 200000, deadlineMs: 60000, continuation: null });
  const historyFull = [];
  for (let i = 0; i < 3; i++) {
    const t0 = performance.now();
    const response = JSON.parse(await addon.request(largeRun.engine, `hf${i}`, historyRequest(100)));
    if (!response.ok) throw new Error(`history reference failed: ${response.error.message}`);
    historyFull.push(performance.now() - t0);
  }
  report.cancellation.historyUncancelled = stats(historyFull);
  const historyCancel = [];
  for (let i = 0; i < 10; i++) {
    const id = `hc${i}`;
    const t0 = performance.now();
    const pending = addon.request(largeRun.engine, id, JSON.stringify({ version: 1, generation: 100, op: 'history',
      rootId: largeRun.rootId, repoId: 'tools/m08', checkoutId: 'tools/m08#main', mode: 'recent', count: 2000,
      radius: 5, scanLimit: 200000, deadlineMs: 60000, continuation: null }));
    await new Promise((resolve) => setTimeout(resolve, 2));
    const cancelAt = performance.now();
    addon.cancel(largeRun.engine, id);
    const response = JSON.parse(await pending);
    historyCancel.push({ ms: performance.now() - cancelAt, cancelled: !response.ok && response.error.code === 'cancelled', total: performance.now() - t0 });
  }
  await addon.disposeEngine(largeRun.engine);

  // Status cancellation latency (20,000 tracked files with touched mtimes).
  const statusDir = mkdtempSync(path.join(scratch, 'status-'));
  mutate(statusDir, 'init', '--quiet', '--initial-branch=develop');
  for (let i = 0; i < 20000; i++) {
    const d = path.join(statusDir, `d${i % 100}`);
    if (i < 100) mkdirSync(d);
    writeFileSync(path.join(d, `f${i}.txt`), `${i}\n`);
  }
  mutate(statusDir, 'add', '.');
  mutate(statusDir, 'commit', '--quiet', '-m', 'many files');
  const later = new Date(Date.now() + 5000);
  for (let i = 0; i < 20000; i++) utimesSync(path.join(statusDir, `d${i % 100}`, `f${i}.txt`), later, later);
  const statusEngine = addon.createEngine(JSON.stringify({ version: 1 }));
  const { rootId: statusRoot } = await register(statusEngine, statusDir);
  const fullStatus = [];
  for (let i = 0; i < 3; i++) {
    const t0 = performance.now();
    await snapshot(statusEngine, statusRoot, i + 1);
    fullStatus.push(performance.now() - t0);
  }
  const statusCancel = [];
  for (let i = 0; i < 10; i++) {
    const engineCold = addon.createEngine(JSON.stringify({ version: 1 }));
    const { rootId: r } = await register(engineCold, statusDir);
    const id = `sc${i}`;
    const pending = addon.request(engineCold, id, JSON.stringify({ version: 1, generation: 1, op: 'snapshot', rootId: r,
      revision: 'HEAD', policies: [], deadlineMs: 60000 }));
    await new Promise((resolve) => setTimeout(resolve, 5));
    const cancelAt = performance.now();
    addon.cancel(engineCold, id);
    const response = JSON.parse(await pending);
    statusCancel.push({ ms: performance.now() - cancelAt, cancelled: !response.ok && response.error.code === 'cancelled' });
    await addon.disposeEngine(engineCold);
  }
  await addon.disposeEngine(statusEngine);
  report.cancellation = {
    ...report.cancellation,
    history: { ...stats(historyCancel.map((c) => c.ms)), cancelledRuns: historyCancel.filter((c) => c.cancelled).length },
    status: { ...stats(statusCancel.map((c) => c.ms)), cancelledRuns: statusCancel.filter((c) => c.cancelled).length,
      fullSnapshotWith20000Files: stats(fullStatus) },
  };

  // Memory plateau and handle eviction across several roots with a small handle limit.
  const roots = [normal, large, makeFixture(), makeFixture()];
  const small = addon.createEngine(JSON.stringify({ version: 1, maxRepositories: 8, workers: 2 }));
  const ids2 = [];
  for (const r of roots) ids2.push((await register(small, r)).rootId);
  const plateau = [];
  let g = 1;
  for (let round = 0; round < 12; round++) {
    for (const id of ids2) await snapshot(small, id, g++);
    plateau.push(+(process.memoryUsage().rss / 2 ** 20).toFixed(1));
  }
  await addon.disposeEngine(small);
  report.memory.manyRootsRssMiBPerRound = plateau;
} finally {
  rmSync(scratch, { recursive: true, force: true });
}

mkdirSync(path.join(root, 'artifacts'), { recursive: true });
const file = path.join(root, 'artifacts', `benchmark-${report.date.replace(/[:.]/g, '-')}.json`);
writeFileSync(file, `${JSON.stringify(report, null, 2)}\n`);
console.log(JSON.stringify({ environment: report.environment, fixtures: report.fixtures, cold: report.cold, warm: report.warm,
  git: report.git, memory: report.memory, cancellation: report.cancellation, changes: report.changes }, null, 2));
console.log(`report: ${path.relative(root, file)}`);
if (report.correctness.some((c) => c.result !== 'PASS')) process.exitCode = 1;
