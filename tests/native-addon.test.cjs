'use strict';
// Real compiled addon only: loads native-bin/<platform>-<arch>/superwatch.node.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { createRequire } = require('node:module');

const requireHere = createRequire(__filename);
const target = `${process.platform}-${process.arch}`;
const addonPath = path.join(__dirname, '..', 'native-bin', target, 'superwatch.node');
const addon = requireHere(addonPath);

const OPTIONS = JSON.stringify({ version: 1 });

// Test-only Git builder with an isolated environment (never used at runtime).
function git(cwd, args, input) {
  const env = { ...process.env };
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR',
    'GIT_OBJECT_DIRECTORY', 'GIT_CONFIG', 'GIT_CONFIG_PARAMETERS', 'GIT_TEMPLATE_DIR']) delete env[key];
  Object.assign(env, {
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(cwd, 'absent-global'), GIT_TERMINAL_PROMPT: '0',
  });
  return execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=f@example.invalid',
    '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=disabled-hooks', '-c', 'init.templateDir=',
    ...args], { cwd, env, input, encoding: 'utf8' }).trim();
}

function fixture(prefix = 'superwatch addon ') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  git(dir, ['init', '--quiet', '--initial-branch=develop']);
  return dir;
}

function commit(dir, subject) {
  git(dir, ['commit', '--quiet', '--allow-empty', '-m', subject]);
  return git(dir, ['rev-parse', 'HEAD']);
}

/// A long linear history (empty trees) whose base is the first commit, so exact
/// ahead/behind walks the whole history.
function largeFixture(commits) {
  const dir = fixture('superwatch large ');
  let stream = '';
  for (let i = 1; i <= commits; i++) {
    const msg = `c${i}\n`;
    stream += `commit refs/heads/develop\nmark :${i}\ncommitter F <f@e> ${1_000_000 + i} +0000\n`;
    stream += `data ${Buffer.byteLength(msg)}\n${msg}`;
    if (i > 1) stream += `from :${i - 1}\n`;
    stream += '\n';
  }
  git(dir, ['fast-import', '--quiet'], stream);
  git(dir, ['reset', '--quiet', '--hard', 'develop']);
  const first = git(dir, ['rev-list', '--max-parents=0', 'HEAD']);
  git(dir, ['update-ref', 'refs/remotes/origin/develop', first]);
  return dir;
}

let ids = 0;
async function call(engine, request) {
  const id = `r${++ids}`;
  const json = await addon.request(engine, id, JSON.stringify(request));
  const response = JSON.parse(json);
  assert.equal(response.requestId, id);
  return response;
}

async function register(engine, dir) {
  const r = await call(engine, { version: 1, generation: 0, op: 'registerRoot', path: dir });
  assert.equal(r.ok, true, JSON.stringify(r));
  return r.data.rootId;
}

function snapshotRequest(rootId, generation) {
  return { version: 1, generation, op: 'snapshot', rootId, revision: 'HEAD', policies: [], deadlineMs: 120_000 };
}

test('exports exactly the persistent API and contract version 1', () => {
  assert.deepEqual(Object.keys(addon).sort(),
    ['cancel', 'contractVersion', 'createEngine', 'disposeEngine', 'request']);
  assert.equal(addon.contractVersion(), 1);
  assert.equal(addon.nativeProbe, undefined, 'temporary probe export removed');
});

test('one engine registers a root, sees external changes between snapshots, then disposes', async () => {
  const dir = fixture();
  const first = commit(dir, 'first');
  const engine = addon.createEngine(OPTIONS);
  const rootId = await register(engine, dir);
  const pending = addon.request(engine, `r${++ids}`, JSON.stringify(snapshotRequest(rootId, 1)));
  assert.ok(pending instanceof Promise, 'request returns a Promise');
  const s1 = JSON.parse(await pending);
  assert.equal(s1.ok, true, JSON.stringify(s1));
  assert.equal(s1.op, 'snapshot');
  assert.equal(s1.generation, 1);
  assert.equal(s1.data.repositories[0].checkouts[0].head.value, first);

  const second = commit(dir, 'second');
  const s2 = await call(engine, snapshotRequest(rootId, 2));
  assert.equal(s2.data.repositories[0].checkouts[0].head.value, second, 'changed refs are fresh');

  const h = await call(engine, {
    version: 1, generation: 2, op: 'history', rootId, repoId: '.', checkoutId: '.#main',
    mode: 'recent', count: 20, radius: 5, scanLimit: 20000, deadlineMs: 60_000, continuation: null,
  });
  assert.equal(h.ok, true, JSON.stringify(h));
  assert.deepEqual(h.data.commits.map((c) => c.subject), ['second', 'first']);

  await addon.disposeEngine(engine);
  assert.throws(() => addon.request(engine, 'after', '{}'), /unknown or disposed engine/);
});

test('malformed JSON, unsupported versions, duplicates and unknown IDs are typed errors', async () => {
  const dir = fixture();
  commit(dir, 'one');
  const engine = addon.createEngine(OPTIONS);
  try {
    const bad = JSON.parse(await addon.request(engine, 'bad', '{not json'));
    assert.equal(bad.ok, false);
    assert.equal(bad.error.code, 'invalidRequest');
    const v2 = await call(engine, { version: 2, generation: 0, op: 'releaseRoot', rootId: 'x' });
    assert.equal(v2.error.code, 'invalidRequest');
    const huge = JSON.parse(await addon.request(engine, 'huge', ' '.repeat((1 << 20) + 1)));
    assert.equal(huge.error.code, 'invalidRequest');
    const unknownRoot = await call(engine, snapshotRequest('root-999', 1));
    assert.equal(unknownRoot.error.code, 'invalidRoot');
    const notRepo = await call(engine, { version: 1, generation: 0, op: 'registerRoot', path: os.tmpdir() });
    assert.equal(notRepo.ok, false);
    const rootId = await register(engine, dir);
    await call(engine, snapshotRequest(rootId, 1));
    const unknownCheckout = await call(engine, {
      version: 1, generation: 1, op: 'history', rootId, repoId: '.', checkoutId: '.#nope',
      mode: 'recent', count: 20, radius: 5, scanLimit: 100, deadlineMs: 1000, continuation: null,
    });
    assert.equal(unknownCheckout.error.code, 'invalidRequest');
    const stale = await call(engine, {
      version: 1, generation: 0, op: 'history', rootId, repoId: '.', checkoutId: '.#main',
      mode: 'recent', count: 20, radius: 5, scanLimit: 100, deadlineMs: 1000, continuation: null,
    });
    assert.equal(stale.error.code, 'changedDuringRefresh');
    assert.throws(() => addon.createEngine('{"version":1,"workers":9}'), /invalid engine options/);
  } finally {
    await addon.disposeEngine(engine);
  }
});

test('large queries keep the JS thread responsive, and cancellation stops native work', async () => {
  const dir = largeFixture(20_000);
  const engine = addon.createEngine(OPTIONS);
  try {
    const rootId = await register(engine, dir);
    let ticks = 0;
    const timer = setInterval(() => { ticks += 1; }, 1);
    const started = performance.now();
    const full = await call(engine, snapshotRequest(rootId, 1));
    const fullMs = performance.now() - started;
    clearInterval(timer);
    assert.equal(full.ok, true, JSON.stringify(full.error));
    assert.equal(full.data.repositories[0].checkouts[0].base.value.ahead, 19_999);
    assert.ok(fullMs > 20, `fixture must be measurable (${fullMs.toFixed(1)} ms)`);
    assert.ok(ticks > 0, `host timer ran ${ticks} times during ${fullMs.toFixed(1)} ms`);
    console.log(`full snapshot ${fullMs.toFixed(1)} ms, host timer ticks ${ticks}`);

    // A fresh engine has cold caches, like the measured run above.
    const cold = addon.createEngine(OPTIONS);
    try {
      const coldRoot = await register(cold, dir);
      const id = `r${++ids}`;
      const t0 = performance.now();
      const pending = addon.request(cold, id, JSON.stringify(snapshotRequest(coldRoot, 1)));
      addon.cancel(cold, id);
      const cancelled = JSON.parse(await pending);
      const cancelledMs = performance.now() - t0;
      assert.equal(cancelled.ok, false);
      assert.equal(cancelled.error.code, 'cancelled');
      assert.ok(cancelledMs < fullMs / 2, `cancelled in ${cancelledMs.toFixed(1)} ms vs ${fullMs.toFixed(1)} ms`);
      console.log(`cancelled snapshot ${cancelledMs.toFixed(1)} ms`);
      addon.cancel(cold, id); // after completion: harmless
      addon.cancel(cold, 'never-existed');

      // Mid-flight: the coordinator is already running when the token flips.
      const midId = `r${++ids}`;
      const t1 = performance.now();
      const mid = addon.request(cold, midId, JSON.stringify(snapshotRequest(coldRoot, 2)));
      await new Promise((resolve) => setTimeout(resolve, 10));
      addon.cancel(cold, midId);
      const midResponse = JSON.parse(await mid);
      const midMs = performance.now() - t1;
      console.log(`mid-flight cancel settled after ${midMs.toFixed(1)} ms`);
      assert.equal(midResponse.ok, false, 'query must not complete after a mid-flight cancel');
      assert.equal(midResponse.error.code, 'cancelled');
      assert.ok(midMs < fullMs * 0.75, `mid-flight ${midMs.toFixed(1)} ms vs full ${fullMs.toFixed(1)} ms`);
    } finally {
      await addon.disposeEngine(cold);
    }
  } finally {
    await addon.disposeEngine(engine);
  }
});

test('disposal during a query settles the query and the dispose promise', async () => {
  const dir = largeFixture(20_000);
  const engine = addon.createEngine(OPTIONS);
  const rootId = await register(engine, dir);
  const pending = addon.request(engine, 'inflight', JSON.stringify(snapshotRequest(rootId, 1)));
  const disposed = addon.disposeEngine(engine);
  const response = JSON.parse(await pending);
  await disposed;
  assert.ok(response.ok === false ? response.error.code === 'cancelled' : response.op === 'snapshot', JSON.stringify(response).slice(0, 300));
  // Cancelling against a disposed engine is a harmless no-op.
  assert.doesNotThrow(() => addon.cancel(engine, 'inflight'));
});
