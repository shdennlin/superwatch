import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import type { NativeResponse } from '../src/backend/contracts';
import { RequestAborted, StaleResponse, type RequestBody } from '../src/backend/client';
import { Controller, type ViewState } from '../src/controller';
import type { DetailsMessageEntry } from '../src/protocol';
import { RepositorySettings, type StateStore } from '../src/settings';
import { ViewStorage } from '../src/pages/storage';

const golden = JSON.parse(readFileSync(new URL('./fixtures/contracts/snapshot-v1.json', import.meta.url), 'utf8'));

class Store implements StateStore {
  values = new Map<string, unknown>();
  get<T>(key: string) { return this.values.get(key) as T | undefined; }
  async update(key: string, value: unknown) { this.values.set(key, value); }
}

type Handler = (generation: number, body: RequestBody) => NativeResponse;

class FakeClient {
  sent: { generation: number; body: RequestBody }[] = [];
  disposed = 0;
  current = 0;
  constructor(public handler: Handler) {}
  async send(generation: number, body: RequestBody) {
    this.sent.push({ generation, body });
    return this.handler(generation, body);
  }
  advance(generation: number) { this.current = Math.max(this.current, generation); }
  rewind(failed: number, to: number) { if (this.current === failed) this.current = to; }
  async dispose() { this.disposed += 1; }
}

const ok = (generation: number, op: any, data: any): NativeResponse =>
  ({ version: 1, requestId: 'q', generation, ok: true, op, data }) as NativeResponse;
const err = (generation: number, code: any, message: string): NativeResponse =>
  ({ version: 1, requestId: 'q', generation, ok: false, error: { code, message } });

function snapshotFor(generation: number, revision: string) {
  return { ...structuredClone(golden), generation, revision };
}

function defaultHandler(generation: number, body: RequestBody): NativeResponse {
  switch (body.op) {
    case 'registerRoot':
      return body.path === '/not-a-repo'
        ? err(0, 'invalidRoot', 'not a repository root')
        : ok(0, 'registerRoot', { rootId: `root:${body.path}`, hashFormats: ['sha1'], capabilities: ['snapshot'] });
    case 'releaseRoot': return ok(0, 'releaseRoot', null);
    case 'snapshot':
      return body.revision === 'nope'
        ? err(generation, 'invalidRevision', 'unknown revision nope')
        : ok(generation, 'snapshot', snapshotFor(generation, body.revision));
    default: throw new Error('unexpected');
  }
}

const noTimers = { set: () => 0, clear: () => undefined };
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

function setup(handler: Handler = defaultHandler) {
  const client = new FakeClient(handler);
  const store = new Store();
  const settings = new RepositorySettings(store);
  const renders: ViewState[] = [];
  const errors: string[] = [];
  const controller = new Controller({
    client: client as never, settings, clock: noTimers,
    render: (state) => renders.push(state), notifyError: (m) => errors.push(m),
    now: () => new Date('2026-11-17T00:00:00Z'),
  });
  return { client, settings, renders, errors, controller };
}

test('a selected root is registered and refreshed only while focused', async () => {
  const h = setup();
  assert.equal(await h.controller.selectRoot('/repo'), true);
  await flush();
  assert.equal(h.client.sent.filter((s) => s.body.op === 'snapshot').length, 0, 'no read while unfocused');
  h.controller.setFocused(true);
  await flush();
  const snapshots = h.client.sent.filter((s) => s.body.op === 'snapshot');
  assert.equal(snapshots.length, 1);
  assert.equal(h.controller.state.snapshot?.revision, 'HEAD');
  assert.equal(h.controller.state.lastSuccess, '2026-11-17T00:00:00.000Z');
});

test('an invalid root is reported and the current root stays', async () => {
  const h = setup();
  await h.controller.selectRoot('/repo');
  assert.equal(await h.controller.selectRoot('/not-a-repo'), false);
  assert.equal(h.controller.root, '/repo');
  assert.match(h.errors[0], /not a repository root/);
});

test('switching roots releases the old root after invalidating it', async () => {
  const h = setup();
  await h.controller.selectRoot('/one');
  await h.controller.selectRoot('/two');
  const ops = h.client.sent.map((s) => s.body.op);
  assert.deepEqual(ops, ['registerRoot', 'registerRoot', 'releaseRoot']);
  assert.deepEqual(h.client.sent[2].body, { op: 'releaseRoot', rootId: 'root:/one' });
});

test('an invalid revision keeps the active snapshot and revision', async () => {
  const h = setup();
  await h.controller.selectRoot('/repo');
  h.controller.setFocused(true);
  await flush();
  const before = h.controller.state.snapshot;
  h.controller.selectRevision('nope');
  await flush();
  assert.equal(h.controller.state.snapshot, before);
  assert.equal(h.controller.state.revision, 'HEAD');
  assert.match(h.errors.at(-1)!, /cannot resolve revision nope/);
  h.controller.selectRevision('v1.0');
  await flush();
  assert.equal(h.controller.state.revision, 'v1.0');
  assert.equal(h.controller.state.snapshot?.revision, 'v1.0');
});

test('a failed refresh keeps the data, marks the error and does not notify', async () => {
  let fail = false;
  const h = setup((g, body) => (fail && body.op === 'snapshot' ? err(g, 'io', 'disk went away') : defaultHandler(g, body)));
  await h.controller.selectRoot('/repo');
  h.controller.setFocused(true);
  await flush();
  const data = h.controller.state.snapshot;
  fail = true;
  h.controller.refresh();
  await flush();
  assert.equal(h.controller.state.snapshot, data);
  assert.equal(h.controller.state.lastError?.message, 'disk went away');
  assert.deepEqual(h.errors, [], 'occurrence/refresh errors stay inline');
});

test('policies are sent with snapshots and dispose releases everything once', async () => {
  const h = setup();
  await h.controller.selectRoot('/repo');
  await h.settings.set('/repo', 'modules/core', { base: 'origin/main' });
  h.controller.setFocused(true);
  await flush();
  const snapshot = h.client.sent.find((s) => s.body.op === 'snapshot')!.body;
  assert.deepEqual(snapshot.op === 'snapshot' && snapshot.policies,
    [{ relativePath: 'modules/core', base: 'origin/main' }]);
  await h.controller.dispose();
  await h.controller.dispose();
  assert.equal(h.client.disposed, 1);
  assert.deepEqual(h.client.sent.at(-1)!.body, { op: 'releaseRoot', rootId: 'root:/repo' });
});

test('visible histories follow the snapshot generation, deduplicate, and stop on blur', async () => {
  const pending: { generation: number; body: RequestBody; settle: (r: NativeResponse) => void }[] = [];
  const h = setup();
  const send = h.client.send.bind(h.client);
  h.client.send = (async (generation: number, body: RequestBody, signal?: AbortSignal) => {
    if (body.op !== 'history') return send(generation, body);
    return new Promise<NativeResponse>((settle, reject) => {
      signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      pending.push({ generation, body, settle });
    });
  }) as never;
  const key = { repoId: 'core', checkoutId: 'core-main', mode: 'recent' as const, count: 20, radius: 5 };
  await h.controller.selectRoot('/repo');
  h.controller.showHistories([key, { ...key }]);
  assert.equal(pending.length, 0, 'no history before focus and a snapshot');
  h.controller.setFocused(true);
  await flush();
  assert.equal(pending.length, 1, 'two pages, one request');
  const snapshotGeneration = h.client.sent.find((s) => s.body.op === 'snapshot')!.generation;
  assert.equal(pending[0].generation, snapshotGeneration, 'history uses the snapshot generation');
  h.controller.setFocused(false);
  await flush();
  assert.equal(h.controller.histories.get(key), undefined, 'blur cancelled the pending history');
});

test('a custom wall reuses histories the All Wall already fetched for the same generation', async () => {
  const requests: RequestBody[] = [];
  const h = setup();
  const send = h.client.send.bind(h.client);
  h.client.send = (async (generation: number, body: RequestBody) => {
    if (body.op !== 'history') return send(generation, body);
    requests.push(body);
    return { version: 1, requestId: 'q', generation, ok: true, op: 'history', data: {
      version: 1, generation, repoId: body.repoId, checkoutId: body.checkoutId, mode: body.mode,
      commits: [], pointerOid: null, checkoutOid: null, boundary: 'complete', frontier: [], continuation: null,
    } } as NativeResponse;
  }) as never;
  await h.controller.selectRoot('/repo');
  h.controller.setFocused(true);
  await flush();
  h.controller.applyPage({ type: 'select', pageId: 'all-wall' });
  await flush();
  const wallRequests = requests.length;
  assert.equal(wallRequests, golden.repositories.filter((r: { checkouts: unknown[] }) => r.checkouts.length).length);
  h.controller.applyPage({ type: 'addPage', id: 'page:custom', page: {
    name: 'Core', layout: 'wall', sources: [{ repo: 'modules/core', worktree: null }],
    sections: { status: true, graph: true, pointer: true }, mode: 'recent', recentCount: 10, pointerRadius: 5, pinned: false,
  } });
  await flush();
  assert.equal(h.controller.pages.active, 'page:custom');
  assert.equal(requests.length, wallRequests, 'same key and generation: no second native request');
  // Hiding the graph section stops history requests for that page entirely.
  h.controller.applyPage({ type: 'editPage', pageId: 'page:custom', changes: { sections: { status: true, graph: false, pointer: true } } });
  h.controller.applyPage({ type: 'select', pageId: 'overview' });
  h.controller.applyPage({ type: 'select', pageId: 'page:custom' });
  await flush();
  assert.equal(requests.length, wallRequests);
});

test('commit details are read for the current generation and a newer selection cancels the older one', async () => {
  const pending: { body: RequestBody; settle: (r: NativeResponse) => void; aborted: () => boolean }[] = [];
  const h = setup();
  const send = h.client.send.bind(h.client);
  h.client.send = (async (generation: number, body: RequestBody, signal?: AbortSignal) => {
    if (body.op !== 'commitDetails') return send(generation, body);
    return new Promise<NativeResponse>((settle, reject) => {
      signal?.addEventListener('abort', () => reject(new RequestAborted()), { once: true });
      pending.push({ body, settle, aborted: () => signal?.aborted ?? false });
    });
  }) as never;
  const entries: DetailsMessageEntry[] = [];
  const controller = new Controller({
    client: h.client as never, settings: h.settings, clock: noTimers, render: () => undefined,
    notifyError: () => undefined, renderDetails: (entry) => entries.push(entry),
  });
  await controller.commitDetails('core', 'core-main', 'a'.repeat(40));
  assert.equal(entries.length, 0, 'no read before a snapshot');
  await controller.selectRoot('/repo');
  controller.setFocused(true);
  await flush();
  const generation = controller.state.snapshot!.generation;
  void controller.commitDetails('core', 'core-main', 'a'.repeat(40));
  void controller.commitDetails('core', 'core-main', 'b'.repeat(40));
  await flush();
  assert.equal(pending.length, 2);
  assert.ok(pending[0].aborted(), 'the older selection was cancelled');
  const body = pending[1].body as Extract<RequestBody, { op: 'commitDetails' }>;
  assert.deepEqual({ op: body.op, repoId: body.repoId, checkoutId: body.checkoutId, oid: body.oid },
    { op: 'commitDetails', repoId: 'core', checkoutId: 'core-main', oid: 'b'.repeat(40) });
  const data = JSON.parse(readFileSync(new URL('./fixtures/contracts/response-commit-details-v1.json', import.meta.url), 'utf8')).data;
  pending[1].settle(ok(generation, 'commitDetails', data));
  await flush();
  assert.deepEqual(entries.map((e) => [e.oid.slice(0, 1), e.state]), [['a', 'pending'], ['b', 'pending'], ['b', 'ready']]);
  assert.equal(entries.at(-1)!.generation, generation);
  assert.equal(entries.at(-1)!.details?.files.length, 3);
});

test('a reloaded webview gets the already loaded histories and details again', async () => {
  const h = setup((generation, body) => body.op === 'history'
    ? ok(generation, 'history', { version: 1, generation, repoId: body.repoId, checkoutId: body.checkoutId, mode: body.mode,
      commits: [], pointerOid: null, checkoutOid: null, boundary: 'complete', frontier: [], continuation: null })
    : defaultHandler(generation, body));
  const histories: string[] = [];
  const controller = new Controller({
    client: h.client as never, settings: h.settings, clock: noTimers, render: () => undefined, notifyError: () => undefined,
    renderHistory: (entry) => histories.push(`${entry.key.repoId}:${entry.state}`),
  });
  await controller.selectRoot('/repo');
  controller.setFocused(true);
  await flush();
  controller.showHistories([{ repoId: 'core', checkoutId: 'core-main', mode: 'recent', count: 20, radius: 5 }]);
  await flush();
  assert.deepEqual(histories, ['core:ready']);
  const requests = h.client.sent.length;
  controller.replayToView();
  assert.deepEqual(histories, ['core:ready', 'core:ready'], 'the ready history is sent again');
  assert.equal(h.client.sent.length, requests, 'replaying never re-reads the repository');
});

test('commit details and file contents still arrive while a newer snapshot is being read', async () => {
  const details = JSON.parse(readFileSync(new URL('./fixtures/contracts/response-commit-details-v1.json', import.meta.url), 'utf8')).data;
  const content = JSON.parse(readFileSync(new URL('./fixtures/contracts/response-file-content-v1.json', import.meta.url), 'utf8')).data;
  const h = setup((generation, body) => {
    if (body.op === 'commitDetails') return ok(generation, 'commitDetails', details);
    if (body.op === 'fileContent') return ok(generation, 'fileContent', content);
    return defaultHandler(generation, body);
  });
  // Like the real client: a response for a generation older than the newest is stale.
  // A snapshot read can be held in flight, as a refresh in progress.
  let hold = false;
  const send = h.client.send.bind(h.client);
  h.client.send = (async (generation: number, body: RequestBody) => {
    const response = await send(generation, body);
    if (generation < h.client.current) throw new StaleResponse(generation, h.client.current);
    return response;
  }) as never;
  const entries: DetailsMessageEntry[] = [];
  const controller = new Controller({
    client: h.client as never, settings: h.settings, clock: noTimers, render: () => undefined,
    notifyError: () => undefined, renderDetails: (entry) => entries.push(entry),
  });
  await controller.selectRoot('/repo');
  controller.setFocused(true);
  await flush();
  const applied = controller.state.snapshot!.generation;
  // A refresh has started: the client is at a newer generation; the snapshot is not in yet.
  let release: () => void = () => undefined;
  hold = true;
  const held = new Promise<void>((resolve) => { release = resolve; });
  h.client.send = ((orig) => (async (generation: number, body: RequestBody) => {
    if (hold && body.op === 'snapshot') { await held; hold = false; }
    return orig(generation, body);
  }) as never)(h.client.send.bind(h.client)) as never;
  controller.refresh();
  await flush();
  assert.ok(h.client.current > applied, 'the client moved to the refresh generation');
  assert.equal(controller.state.snapshot!.generation, applied, 'the shown snapshot is still the older one');
  // Details asked for now wait for the refresh, then are read under its generation.
  const reading = controller.commitDetails('core', 'core-main', 'a'.repeat(40));
  const file = controller.fileContent('core', 'core-main', 'a'.repeat(40), 'README.md');
  await flush();
  assert.deepEqual(entries.map((e) => e.state), ['pending'], 'nothing sent into the refresh window');
  release();
  await reading;
  assert.ok(await file, 'a file side is read too');
  assert.deepEqual(entries.map((e) => e.state), ['pending', 'ready'], 'never left pending');
  const sent = h.client.sent.filter((s) => s.body.op === 'commitDetails' || s.body.op === 'fileContent');
  assert.ok(sent.every((s) => s.generation === h.client.current), 'read under the new snapshot');
});

/** Drops replies older than the newest started read, like BackendClient. */
class StrictClient extends FakeClient {
  async send(generation: number, body: RequestBody) {
    const response = await super.send(generation, body);
    if (generation > 0 && generation < this.current) throw new StaleResponse(generation, this.current);
    return response;
  }
}

test('F: after a snapshot read fails, follow-up reads still answer under the shown snapshot', async () => {
  let failSnapshots = false;
  const client = new StrictClient((generation, body) => {
    if (body.op === 'snapshot' && failSnapshots) return err(generation, 'deadline', 'deadline exceeded during status');
    if (body.op === 'commitDetails') {
      return ok(generation, 'commitDetails', { version: 1, generation, repoId: body.repoId, checkoutId: body.checkoutId, oid: body.oid,
        parents: [], author: { name: 'a', email: 'a@x.invalid', time: 1, offset: 0 }, committer: { name: 'a', email: 'a@x.invalid', time: 1, offset: 0 },
        message: 'm', comparedTo: null, files: [], filesTruncated: false });
    }
    return defaultHandler(generation, body);
  });
  const store = new Store();
  const details: string[] = [];
  const controller = new Controller({
    client: client as never, settings: new RepositorySettings(store), clock: noTimers,
    render: () => undefined, notifyError: () => undefined, now: () => new Date('2026-11-17T00:00:00Z'),
    renderDetails: (entry) => details.push(entry.state),
  });
  await controller.selectRoot('/repo');
  controller.setFocused(true);
  await flush();
  const shown = controller.state.snapshot!.generation;
  failSnapshots = true;
  controller.refresh();
  await flush();
  await flush();
  assert.equal(controller.state.snapshot!.generation, shown, 'the failed read changed nothing shown');
  assert.equal(client.current, shown, 'the failed read no longer makes the shown generation stale');
  const repo = controller.state.snapshot!.repositories[0];
  await controller.commitDetails(repo.id, repo.checkouts[0].id, 'b'.repeat(40));
  assert.equal(details.at(-1), 'ready');
});

/** A client whose snapshot reads can be held open and are cancelled by their signal. */
class HoldingClient extends StrictClient {
  hold = false;
  async send(generation: number, body: RequestBody, signal?: AbortSignal) {
    if (body.op === 'snapshot' && this.hold) {
      this.sent.push({ generation, body });
      return new Promise<NativeResponse>((_, reject) => {
        signal?.addEventListener('abort', () => reject(new RequestAborted()), { once: true });
      });
    }
    return super.send(generation, body);
  }
}

test('#1, #8: a read stopped by blur or a restart reads no histories again; the core stopped it, so the shown snapshot is current', async () => {
  const client = new HoldingClient(defaultHandler);
  const controller = new Controller({
    client: client as never, settings: new RepositorySettings(new Store()), clock: noTimers,
    render: () => undefined, notifyError: () => undefined, now: () => new Date('2026-11-17T00:00:00Z'),
  });
  let retries = 0;
  controller.histories.retryStale = () => { retries += 1; };
  await controller.selectRoot('/repo');
  controller.setFocused(true);
  await flush();
  client.hold = true;
  controller.refresh();
  await flush();
  const shown = controller.state.snapshot!.generation;
  // Blur stops the read: no history work may start. This core honoured the cancel (no
  // answer), so answers under the shown snapshot are current again (review 3 #1).
  controller.setFocused(false);
  await flush();
  assert.equal(retries, 0, 'no reads after blur');
  assert.equal(client.current, shown, 'the core kept the shown snapshot');
  // A restart (refresh during a read) is the same: the next read follows at once.
  controller.setFocused(true);
  await flush();
  controller.refresh();
  await flush();
  assert.equal(retries, 0, 'no wasted reads on a restart');
});

// ---- third review (40ee3a3..174ff2d) -------------------------------------------------

const detailsHandler = (generation: number, body: RequestBody): NativeResponse => {
  if (body.op === 'commitDetails') {
    return ok(generation, 'commitDetails', { version: 1, generation, repoId: body.repoId, checkoutId: body.checkoutId, oid: body.oid,
      parents: [], author: { name: 'a', email: 'a@x.invalid', time: 1, offset: 0 }, committer: { name: 'a', email: 'a@x.invalid', time: 1, offset: 0 },
      message: 'm', comparedTo: null, files: [], filesTruncated: false });
  }
  return defaultHandler(generation, body);
};

/** A held snapshot read whose cancel the core either honoured (no answer kept) or was
 * too late for (it finished and made that snapshot its latest). */
class CancellingClient extends StrictClient {
  hold = false;
  finishesAnyway = false;
  async send(generation: number, body: RequestBody, signal?: AbortSignal) {
    if (body.op === 'snapshot' && this.hold) {
      this.sent.push({ generation, body });
      const answer = this.finishesAnyway ? this.handler(generation, body) : undefined;
      return new Promise<NativeResponse>((_, reject) => {
        signal?.addEventListener('abort', () => reject(new RequestAborted(answer)), { once: true });
      });
    }
    return super.send(generation, body);
  }
}

for (const finishesAnyway of [false, true]) {
  test(`review 3 #1: after blur stops a snapshot read (${finishesAnyway ? 'the core finished it' : 'the core stopped'}), a diff or details opened meanwhile still read`, async () => {
    const client = new CancellingClient(detailsHandler);
    const details: string[] = [];
    const controller = new Controller({
      client: client as never, settings: new RepositorySettings(new Store()), clock: noTimers,
      render: () => undefined, notifyError: () => undefined, now: () => new Date('2026-11-17T00:00:00Z'),
      renderDetails: (entry) => details.push(entry.state === 'error' ? `error: ${entry.error?.message}` : entry.state),
    });
    let retries = 0;
    controller.histories.retryStale = () => { retries += 1; };
    await controller.selectRoot('/repo');
    controller.setFocused(true);
    await flush();
    const repo = controller.state.snapshot!.repositories[0];
    client.hold = true;
    client.finishesAnyway = finishesAnyway;
    controller.refresh();
    await flush();
    const inFlight = client.current;
    const historiesBefore = client.sent.filter((s) => s.body.op === 'history').length;
    controller.setFocused(false); // a diff editor opened from the panel takes focus
    await flush();
    client.hold = false;
    await controller.commitDetails(repo.id, repo.checkouts[0].id, 'b'.repeat(40));
    assert.equal(details.at(-1), 'ready');
    // The shown snapshot is the one the core holds: its own when it finished.
    assert.equal(controller.state.snapshot!.generation, finishesAnyway ? inFlight : inFlight - 1);
    // And still no history read while unfocused.
    assert.equal(retries, 0);
    assert.equal(client.sent.filter((s) => s.body.op === 'history').length, historiesBefore);
  });
}

// ---- one repository: its page opens by itself ----------------------------------------

/** Only the root (no submodules, nothing else in its folder). */
const onlyRoot: Handler = (generation, body) => {
  const response = defaultHandler(generation, body);
  if (body.op !== 'snapshot' || !response.ok || response.op !== 'snapshot') return response;
  return { ...response, data: { ...response.data, repositories: response.data.repositories.filter((r) => r.relativePath === '.') } };
};

function withStorage(handler: Handler, store = new Store()) {
  const client = new FakeClient(handler);
  const controller = new Controller({
    client: client as never, settings: new RepositorySettings(new Store()), clock: noTimers,
    render: () => undefined, notifyError: () => undefined, now: () => new Date('2026-11-17T00:00:00Z'),
    storageFor: (root) => new ViewStorage(store, `file://${root}`, () => undefined, () => undefined),
  });
  return { controller, store };
}
const opened = async (controller: Controller) => {
  await controller.selectRoot('/repo');
  controller.setFocused(true);
  await flush();
  return controller.pages.active;
};

test('a root that is the only repository opens on its own page the first time', async () => {
  const { controller } = withStorage(onlyRoot);
  assert.equal(await opened(controller), 'detail:root-main');
});

test('more than one repository, or pages already saved for this root, stay on Overview', async () => {
  assert.equal(await opened(withStorage(defaultHandler).controller), 'overview');
  // Saved before: what was chosen (Overview here) is kept.
  const store = new Store();
  const first = withStorage(defaultHandler, store);
  await opened(first.controller);
  first.controller.applyPage({ type: 'select', pageId: 'all-wall' });
  first.controller.applyPage({ type: 'select', pageId: 'overview' });
  await first.controller.dispose();
  assert.equal(await opened(withStorage(onlyRoot, store).controller), 'overview');
});

test('the page opens once: going back to Overview stays there on the next snapshot', async () => {
  const { controller } = withStorage(onlyRoot);
  assert.equal(await opened(controller), 'detail:root-main');
  controller.applyPage({ type: 'select', pageId: 'overview' });
  controller.refresh();
  await flush();
  assert.equal(controller.pages.active, 'overview');
});
