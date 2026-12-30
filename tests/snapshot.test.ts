import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  BackendClient, ClientDisposed, RequestAborted, StaleResponse,
} from '../src/backend/client';
import type { NativeAddon } from '../src/backend/contracts';
import { DecodeError } from '../src/backend/decode';
import { loadNative } from '../src/backend/loader';

const fixture = (name: string) =>
  readFileSync(new URL(`./fixtures/contracts/${name}`, import.meta.url), 'utf8');

/** Fake addon whose requests settle only when the test says so. */
class FakeAddon implements NativeAddon {
  requests: { engineId: string; requestId: string; json: string; settle: (json: string) => void }[] = [];
  cancelled: string[] = [];
  disposals = 0;
  contractVersion() { return 1; }
  createEngine() { return 'engine-1'; }
  request(engineId: string, requestId: string, json: string): Promise<string> {
    return new Promise((settle) => this.requests.push({ engineId, requestId, json, settle }));
  }
  cancel(_engineId: string, requestId: string) { this.cancelled.push(requestId); }
  async disposeEngine() { this.disposals += 1; }
  /** Answer request `index` with a golden response rewritten to its ID/generation. */
  answer(index: number, name = 'response-release-v1.json', change?: (v: any) => void) {
    const request = this.requests[index];
    const value = JSON.parse(fixture(name));
    value.requestId = request.requestId;
    value.generation = JSON.parse(request.json).generation;
    if (value.data && typeof value.data === 'object' && 'generation' in value.data) {
      value.data.generation = value.generation;
    }
    change?.(value);
    request.settle(JSON.stringify(value));
  }
}

const release = { op: 'releaseRoot', rootId: 'root-1' } as const;
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

/** A signal that counts its listeners, to prove registrations are removed. */
function countingSignal() {
  const controller = new AbortController();
  let listeners = 0;
  const signal = controller.signal;
  const add = signal.addEventListener.bind(signal);
  const remove = signal.removeEventListener.bind(signal);
  signal.addEventListener = ((...args: Parameters<typeof add>) => { listeners += 1; add(...args); }) as typeof add;
  signal.removeEventListener = ((...args: Parameters<typeof remove>) => { listeners -= 1; remove(...args); }) as typeof remove;
  return { controller, signal, listeners: () => listeners };
}

test('requests carry the envelope, unique IDs, and decoded results', async () => {
  const addon = new FakeAddon();
  const client = new BackendClient(addon, 'engine-1');
  const a = client.send(3, release);
  const b = client.send(3, release);
  await tick();
  assert.equal(addon.requests.length, 2);
  assert.notEqual(addon.requests[0].requestId, addon.requests[1].requestId);
  assert.deepEqual(JSON.parse(addon.requests[0].json), { version: 1, generation: 3, op: 'releaseRoot', rootId: 'root-1' });
  addon.answer(0);
  addon.answer(1, 'response-error-v1.json');
  const first = await a;
  assert.equal(first.ok && first.op, 'releaseRoot');
  const second = await b;
  assert.equal(!second.ok && second.error.code, 'changedDuringRefresh');
});

test('an already aborted signal creates no native work', async () => {
  const addon = new FakeAddon();
  const client = new BackendClient(addon, 'engine-1');
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(client.send(1, release, controller.signal), RequestAborted);
  assert.equal(addon.requests.length, 0);
});

test('abort cancels natively, discards the result and removes the listener', async () => {
  const addon = new FakeAddon();
  const client = new BackendClient(addon, 'engine-1');
  const { controller, signal, listeners } = countingSignal();
  const pending = client.send(1, release, signal);
  await tick();
  assert.equal(listeners(), 1);
  controller.abort();
  assert.deepEqual(addon.cancelled, [addon.requests[0].requestId]);
  addon.answer(0); // native finished anyway: the client must not publish it
  await assert.rejects(pending, RequestAborted);
  assert.equal(listeners(), 0);

  const { signal: other, listeners: otherListeners } = countingSignal();
  const done = client.send(1, release, other);
  await tick();
  addon.answer(1);
  await done;
  assert.equal(otherListeners(), 0, 'listener removed on success too');
});

test('stale generations are discarded even when the native reply is valid', async () => {
  const addon = new FakeAddon();
  const client = new BackendClient(addon, 'engine-1');
  const old = client.send(1, release);
  await tick();
  client.advance(2);
  addon.answer(0);
  await assert.rejects(old, StaleResponse);
});

test('root registration (generation 0) is never stale: switching roots works after snapshots ran', async () => {
  const addon = new FakeAddon();
  const client = new BackendClient(addon, 'engine-1');
  client.advance(7);
  const registered = client.send(0, release);
  await tick();
  addon.answer(0);
  const response = await registered;
  assert.equal(response.ok && response.op, 'releaseRoot');
});

test('mismatched echoes and malformed nested data are protocol errors', async () => {
  const addon = new FakeAddon();
  const client = new BackendClient(addon, 'engine-1');
  const wrongId = client.send(1, release);
  const wrongGeneration = client.send(1, release);
  const malformed = client.send(1, { op: 'snapshot', rootId: 'r', revision: 'HEAD', policies: [], deadlineMs: 1 });
  await tick();
  addon.answer(0, undefined, (v) => { v.requestId = 'someone-else'; });
  addon.answer(1, undefined, (v) => { v.generation = 9; });
  addon.answer(2, 'response-snapshot-v1.json', (v) => { v.data.repositories[0].checkouts[0].locked = 'no'; });
  await assert.rejects(wrongId, DecodeError);
  await assert.rejects(wrongGeneration, DecodeError);
  await assert.rejects(malformed, /locked/);
});

test('dispose is idempotent and refuses later requests', async () => {
  const addon = new FakeAddon();
  const client = new BackendClient(addon, 'engine-1');
  await Promise.all([client.dispose(), client.dispose()]);
  await client.dispose();
  assert.equal(addon.disposals, 1);
  await assert.rejects(client.send(1, release), ClientDisposed);
});

test('the real addon loads through the loader and its responses decode', async () => {
  const loaded = loadNative(join(import.meta.dir, '..'));
  assert.ok(loaded.ok, loaded.ok ? '' : loaded.message);
  const dir = mkdtempSync(join(tmpdir(), 'superwatch client '));
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=F', '-c', 'user.email=f@e.invalid',
    '-c', 'commit.gpgsign=false', ...args], {
    cwd: dir, env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(dir, 'none') },
  });
  git('init', '--quiet', '--initial-branch=develop');
  git('commit', '--quiet', '--allow-empty', '-m', 'wire parity');
  const client = BackendClient.create(loaded.addon);
  try {
    const registered = await client.send(0, { op: 'registerRoot', path: dir });
    assert.ok(registered.ok && registered.op === 'registerRoot', JSON.stringify(registered));
    const rootId = registered.data.rootId;
    const snapshot = await client.send(1, { op: 'snapshot', rootId, revision: 'HEAD', policies: [], deadlineMs: 30_000 });
    assert.ok(snapshot.ok && snapshot.op === 'snapshot');
    assert.equal(snapshot.data.repositories[0].checkouts[0].branch.state, 'exact');
    const history = await client.send(1, {
      op: 'history', rootId, repoId: '.', checkoutId: '.#main', mode: 'recent', count: 20, radius: 5,
      scanLimit: 1000, deadlineMs: 30_000, continuation: null,
    });
    assert.ok(history.ok && history.op === 'history');
    assert.equal(history.data.commits[0].subject, 'wire parity');
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(client.send(1, release, controller.signal), RequestAborted);
  } finally {
    await client.dispose();
  }
});

// ---- H5: snapshot and visible history coordination -----------------------------
import { allWall, HistoryCoordinator, historyKey, type HistoryKey } from '../src/snapshot';
import type { RequestBody as Body } from '../src/backend/client';

const goldenSnapshot = () => JSON.parse(fixture('snapshot-v1.json'));
const historyData = (generation: number, key: HistoryKey, subject = 'c', continuation: string | null = null) => ({
  version: 1, generation, repoId: key.repoId, checkoutId: key.checkoutId, mode: key.mode,
  commits: [{ oid: '0123456789abcdef0123456789abcdef01234567', parents: [], time: 1, subject, refs: [] }],
  pointerOid: null, checkoutOid: null, boundary: 'complete', frontier: [], continuation,
});

class FakeSend {
  calls: { generation: number; body: Body; signal?: AbortSignal; resolve: (r: NativeResponse) => void; reject: (e: unknown) => void }[] = [];
  send = (generation: number, body: Body, signal?: AbortSignal) => new Promise<NativeResponse>((resolve, reject) => {
    signal?.addEventListener('abort', () => reject(new RequestAborted()), { once: true });
    this.calls.push({ generation, body, signal, resolve, reject });
  });
  reply(index: number, subject = 'c', continuation: string | null = null) {
    const call = this.calls[index];
    const body = call.body as Extract<Body, { op: 'history' }>;
    call.resolve({ version: 1, requestId: 'q', generation: call.generation, ok: true, op: 'history',
      data: historyData(call.generation, { repoId: body.repoId, checkoutId: body.checkoutId, mode: body.mode, count: body.count, radius: body.radius }, subject, continuation) } as NativeResponse);
  }
  fail(index: number, code: any = 'invalidRequest') {
    const call = this.calls[index];
    call.resolve({ version: 1, requestId: 'q', generation: call.generation, ok: false, error: { code, message: 'gone' } });
  }
}

const core: HistoryKey = { repoId: 'core', checkoutId: 'core-main', mode: 'recent', count: 20, radius: 5 };
const rootKey: HistoryKey = { repoId: 'root', checkoutId: 'root-main', mode: 'recent', count: 20, radius: 5 };

function coordinator() {
  const fake = new FakeSend();
  const changes: string[] = [];
  const c = new HistoryCoordinator(fake.send, (key) => changes.push(key));
  c.setSnapshot('root-1', { ...goldenSnapshot(), generation: 5 });
  return { fake, changes, c };
}

test('two pages showing one checkout share a single native history request', async () => {
  const { fake, c } = coordinator();
  c.require([core, { ...core }, core]);
  assert.equal(fake.calls.length, 1);
  const body = fake.calls[0].body as Extract<Body, { op: 'history' }>;
  assert.deepEqual([fake.calls[0].generation, body.repoId, body.checkoutId, body.mode, body.count, body.continuation],
    [5, 'core', 'core-main', 'recent', 20, null]);
  fake.reply(0, 'shared');
  await tick();
  assert.equal(c.get(core)?.history?.commits[0].subject, 'shared');
});

test('out-of-order replies land only in their own graph', async () => {
  const { fake, c } = coordinator();
  c.require([core, rootKey]);
  fake.reply(1, 'root graph');
  fake.reply(0, 'core graph');
  await tick();
  assert.equal(c.get(rootKey)?.history?.commits[0].subject, 'root graph');
  assert.equal(c.get(core)?.history?.commits[0].subject, 'core graph');
});

test('a mode change mid-query cancels the old request and never applies its reply', async () => {
  const { fake, c } = coordinator();
  c.require([core]);
  const pointer: HistoryKey = { ...core, mode: 'pointer' };
  c.require([pointer]);
  assert.equal(fake.calls[0].signal?.aborted, true, 'old mode request cancelled natively');
  assert.equal(fake.calls.length, 2);
  fake.reply(1, 'pointer graph');
  await tick();
  assert.equal(c.get(core), undefined);
  assert.equal(c.get(pointer)?.history?.commits[0].subject, 'pointer graph');
});

test('All Wall stays complete regardless of which repository tabs are open', () => {
  const { c } = coordinator();
  const snapshot = goldenSnapshot();
  c.require([core]);
  c.require([]);
  assert.deepEqual(allWall(snapshot).map((r) => r.id), snapshot.repositories.map((r: { id: string }) => r.id));
});

test('a failing repository does not prevent other graphs from arriving', async () => {
  const { fake, c } = coordinator();
  c.require([core, rootKey]);
  fake.fail(0);
  fake.reply(1, 'still here');
  await tick();
  assert.equal(c.get(core)?.state, 'error');
  assert.equal(c.get(rootKey)?.history?.commits[0].subject, 'still here');
});

test('changed snapshots refetch with the new generation; unchanged ones reuse the display', async () => {
  const { fake, c } = coordinator();
  c.require([core]);
  fake.reply(0);
  await tick();
  c.setSnapshot('root-1', { ...goldenSnapshot(), generation: 6, takenAt: 'later' });
  assert.equal(fake.calls.length, 1, 'identical repository data: no new history query');
  assert.equal(c.get(core)?.state, 'ready');
  // Another repository changing does not touch this one.
  const other = goldenSnapshot();
  other.generation = 7;
  other.repositories[0].checkouts[0].locked = true;
  c.setSnapshot('root-1', other);
  assert.equal(fake.calls.length, 1, 'only the changed repository is read again');
  const changed = goldenSnapshot();
  changed.generation = 8;
  changed.repositories[0].checkouts[0].locked = true;
  changed.repositories[1].checkouts[0].locked = true;
  c.setSnapshot('root-1', changed);
  assert.equal(fake.calls.length, 2);
  assert.equal(fake.calls[1].generation, 8);
  // Read again over the old graph: still shown while pending, then replaced whole.
  assert.equal(c.get(core)?.state, 'pending');
  assert.equal(c.get(core)?.history?.commits.length, 1);
  fake.reply(1, 'new graph');
  await tick();
  assert.equal(c.get(core)?.history?.commits[0].subject, 'new graph');
});

test('editing files (status counts only) never reads a history again', async () => {
  const { fake, c } = coordinator();
  c.require([core]);
  fake.reply(0);
  await tick();
  const edited = goldenSnapshot();
  edited.generation = 6;
  edited.repositories[1].checkouts[0].status = { state: 'exact', value: { staged: 1, modified: 9, untracked: 3, conflicts: 0 } };
  c.setSnapshot('root-1', edited);
  assert.equal(fake.calls.length, 1);
  assert.equal(c.get(core)?.state, 'ready');
});

test('a hidden history that went stale keeps its graph and is read again only when shown', async () => {
  const { fake, c } = coordinator();
  c.require([core]);
  fake.reply(0, 'displayed');
  await tick();
  c.require([]);
  const changed = goldenSnapshot();
  changed.generation = 6;
  changed.repositories[1].checkouts[0].locked = true;
  c.setSnapshot('root-1', changed);
  assert.equal(fake.calls.length, 1, 'hidden: not read yet');
  assert.equal(c.get(core)?.history?.commits[0].subject, 'displayed');
  c.require([core]);
  assert.equal(fake.calls.length, 2, 'shown again: read again');
  assert.equal(fake.calls[1].generation, 6);
  assert.equal(c.get(core)?.state, 'pending');
  assert.equal(c.get(core)?.history?.commits[0].subject, 'displayed', 'no Loading: the old graph stays until the new one');
  // Leaving before it answers keeps the old graph, and coming back asks again.
  c.require([]);
  assert.equal(fake.calls[1].signal?.aborted, true);
  assert.equal(c.get(core)?.history?.commits[0].subject, 'displayed');
  c.require([core]);
  assert.equal(fake.calls.length, 3);
});

test('blur cancels outstanding history work but keeps what is displayed', async () => {
  const { fake, c } = coordinator();
  c.require([core, rootKey]);
  fake.reply(0, 'displayed');
  await tick();
  c.cancelAll();
  assert.equal(fake.calls[1].signal?.aborted, true);
  assert.equal(c.get(core)?.history?.commits[0].subject, 'displayed');
  assert.equal(c.get(rootKey), undefined);
});

test('load more uses the continuation only within the same generation', async () => {
  const { fake, c } = coordinator();
  c.require([core]);
  fake.reply(0, 'first page', 'token-5');
  await tick();
  c.loadMore(core, 20);
  const more = fake.calls[1].body as Extract<Body, { op: 'history' }>;
  assert.deepEqual([more.continuation, more.count], ['token-5', 20]);
  fake.reply(1, 'second page');
  await tick();
  const changed = goldenSnapshot();
  changed.generation = 8;
  changed.repositories[1].checkouts[0].label = 'renamed';
  c.setSnapshot('root-1', changed);
  const refetch = fake.calls[2].body as Extract<Body, { op: 'history' }>;
  assert.equal(fake.calls[2].generation, 8);
  assert.equal(refetch.continuation, null, 'the old generation token is never reused');
  assert.equal(refetch.count, 20);
  assert.ok(historyKey(core).includes('core-main'));
});

test('load more after a newer snapshot that left the history unchanged re-reads the rows shown, under the new generation', async () => {
  const { fake, c } = coordinator();
  c.require([core]);
  fake.reply(0, 'first page', 'token-5');
  await tick();
  const shown = c.get(core)!.history!.commits.length;
  const same = goldenSnapshot();
  same.generation = 8;
  c.setSnapshot('root-1', same);
  await tick();
  const before = fake.calls.length;
  c.loadMore(core, 20);
  assert.equal(fake.calls.length, before + 1, 'a stale slot still loads more');
  const more = fake.calls[before].body as Extract<Body, { op: 'history' }>;
  assert.equal(fake.calls[before].generation, 8);
  assert.equal(more.continuation, null, 'the older generation token is never used');
  assert.equal(more.count, shown + 20, 'the rows already shown, plus the page');
});

test('a history reply made stale by a newer snapshot read is not an error: the graph stays and is read again', async () => {
  const { fake, changes, c } = coordinator();
  c.require([core]);
  fake.reply(0, 'shown');
  await tick();
  // The repository changes; while it is read again, a newer snapshot read starts.
  const changed = goldenSnapshot();
  changed.generation = 6;
  changed.repositories[1].checkouts[0].locked = true;
  c.setSnapshot('root-1', changed);
  assert.equal(fake.calls.length, 2);
  fake.calls[1].reject(new StaleResponse(6, 8));
  await tick();
  assert.equal(c.get(core)?.state, 'ready', 'not an error');
  assert.equal(c.get(core)?.history?.commits[0].subject, 'shown');
  assert.ok(changes.length >= 2, 'the page is told the read ended');
  // That newer snapshot lands, unchanged for this repository: it is read again anyway.
  c.setSnapshot('root-1', { ...changed, generation: 8 });
  assert.equal(fake.calls.length, 3);
  assert.equal(fake.calls[2].generation, 8);
  fake.reply(2, 'fresh');
  await tick();
  assert.equal(c.get(core)?.history?.commits[0].subject, 'fresh');
});

test('a first read made stale shows Loading, not an error, and is read with the next snapshot', async () => {
  const { fake, c } = coordinator();
  c.require([core]);
  fake.calls[0].reject(new StaleResponse(5, 6));
  await tick();
  assert.notEqual(c.get(core)?.state, 'error');
  c.setSnapshot('root-1', { ...goldenSnapshot(), generation: 6 });
  assert.equal(fake.calls.length, 2);
  assert.equal(fake.calls[1].generation, 6);
});

test('a failed history read is tried again with the next snapshot even when nothing changed', async () => {
  const { fake, c } = coordinator();
  c.require([core]);
  fake.fail(0, 'io');
  await tick();
  assert.equal(c.get(core)?.state, 'error');
  c.setSnapshot('root-1', { ...goldenSnapshot(), generation: 6 });
  assert.equal(fake.calls.length, 2, 'retried although the repository did not change');
  fake.reply(1, 'recovered');
  await tick();
  assert.equal(c.get(core)?.state, 'ready');
  assert.equal(c.get(core)?.history?.commits[0].subject, 'recovered');
});

test('F: retryStale reads a stale slot again under the current generation (a newer read failed)', async () => {
  const { fake, c } = coordinator();
  c.require([core]);
  fake.calls[0].reject(new StaleResponse(5, 6));
  await tick();
  assert.equal(fake.calls.length, 1);
  c.retryStale();
  assert.equal(fake.calls.length, 2);
  assert.equal(fake.calls[1].generation, 5);
});

test('F: rewind makes the shown generation current again only if no newer read started', async () => {
  const addon = new FakeAddon();
  const client = new BackendClient(addon, 'engine-1');
  client.advance(5);
  client.rewind(5, 3);
  const shown = client.send(3, release);
  await tick();
  addon.answer(0);
  assert.equal((await shown).ok, true, 'generation 3 is current again');
  client.advance(7);
  client.rewind(6, 3); // a read that is no longer the newest: nothing changes
  const old = client.send(3, release);
  await tick();
  addon.answer(1);
  await assert.rejects(old, StaleResponse);
});

test('review 3 #1: a stopped request says what the core answered anyway (it may have finished first)', async () => {
  const addon = new FakeAddon();
  const client = new BackendClient(addon, 'engine-1');
  const controller = new AbortController();
  const pending = client.send(1, release, controller.signal);
  await tick();
  controller.abort();
  addon.answer(0); // the core finished before it saw the cancel
  const stopped = await pending.then(() => null, (reason: unknown) => reason);
  assert.ok(stopped instanceof RequestAborted);
  assert.equal(stopped.answer?.ok && stopped.answer.op, 'releaseRoot');
  // Stopped before anything was sent: there is no answer.
  await assert.rejects(client.send(1, release, controller.signal), (reason: unknown) =>
    reason instanceof RequestAborted && reason.answer === undefined);
});

/** Answer a history call with `rows` commits, as the native core's full prefix would. */
function replyRows(fake: FakeSend, index: number, rows: number, continuation: string | null) {
  const call = fake.calls[index];
  const body = call.body as Extract<Body, { op: 'history' }>;
  const key = { repoId: body.repoId, checkoutId: body.checkoutId, mode: body.mode, count: body.count, radius: body.radius };
  const data = historyData(call.generation, key, 'c', continuation);
  call.resolve({ version: 1, requestId: 'q', generation: call.generation, ok: true, op: 'history',
    data: { ...data, commits: Array.from({ length: rows }, () => data.commits[0]) } } as NativeResponse);
}

test('a graph longer than one request may ask for is read again in steps', async () => {
  const { fake, c } = coordinator();
  const asked = (index: number) => {
    const body = fake.calls[index].body as Extract<Body, { op: 'history' }>;
    return [body.count, body.continuation];
  };
  c.require([core]);
  replyRows(fake, 0, 1900, 'token-1900');
  await tick();
  c.loadMore(core, 300);
  replyRows(fake, 1, 2200, 'token-2200');
  await tick();
  const changed = goldenSnapshot();
  changed.generation = 8;
  changed.repositories[1].checkouts[0].locked = true;
  c.setSnapshot('root-1', changed);
  assert.deepEqual(asked(2), [2000, null], 'no request exceeds the native limit');
  replyRows(fake, 2, 2000, 'token-2000');
  await tick();
  assert.equal(c.get(core)?.history?.commits.length, 2200, 'the old graph stays until the rows shown are all read');
  assert.deepEqual(asked(3), [200, 'token-2000']);
  replyRows(fake, 3, 2200, 'token-2200');
  await tick();
  assert.equal(c.get(core)?.state, 'ready');
  assert.equal(c.get(core)?.history?.commits.length, 2200);
});
