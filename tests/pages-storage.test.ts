import assert from 'node:assert/strict';
import { test } from 'node:test';
import { detailId, initialViews, reducePages, type SavedViews } from '../src/pages/model';
import { decodeViews, ViewStorage, viewsKey, type StateStore } from '../src/pages/storage';
import { twelveRepositories } from './ui/fixtures';

class MemoryStore implements StateStore {
  values = new Map<string, unknown>();
  writes = 0;
  get<T>(key: string) { return structuredClone(this.values.get(key)) as T | undefined; }
  async update(key: string, value: unknown) {
    this.writes += 1;
    if (value === undefined) this.values.delete(key); else this.values.set(key, structuredClone(value));
  }
}

class FakeTimers {
  pending = new Map<number, () => void>();
  next = 0;
  set = (callback: () => void) => { const id = ++this.next; this.pending.set(id, callback); return id; };
  clear = (id: unknown) => { this.pending.delete(id as number); };
  fire() { for (const [id, callback] of [...this.pending]) { this.pending.delete(id); callback(); } }
}

const context = { snapshot: twelveRepositories() };
const edit = (views: SavedViews) => reducePages(views, { type: 'addPage', id: 'page:a', page: {
  name: 'Backend', layout: 'wall', sources: [{ repo: 'services/m02', worktree: 'wt' }],
  sections: { status: true, graph: true, pointer: true }, mode: 'recent', recentCount: 10, pointerRadius: 5, pinned: false,
} }, context);

function storage(store: StateStore, root = 'file:///work/one', timers = new FakeTimers()) {
  return { s: new ViewStorage(store, root, timers.set, timers.clear), timers };
}

test('the key is per canonical root URI', () => {
  assert.equal(viewsKey('file:///work/a b'), 'superwatch.views.v1:file%3A%2F%2F%2Fwork%2Fa%20b');
});

test('two roots save and load independently', async () => {
  const store = new MemoryStore();
  const one = storage(store, 'file:///one').s;
  const two = storage(store, 'file:///two').s;
  await one.saveNow(edit(initialViews()));
  assert.equal(two.load().views.pages.length, 0);
  assert.equal(storage(store, 'file:///one').s.load().views.pages[0].name, 'Backend');
});

test('counts per mode, scroll and the active page round-trip; a missing page falls back to Overview', async () => {
  const store = new MemoryStore();
  const { s } = storage(store);
  let views = reducePages(initialViews(), { type: 'openDetail', checkoutId: 'services/m04#main' }, context);
  const id = detailId('services/m04#main');
  for (const action of [
    { type: 'setCount', pageId: id, count: 40 }, { type: 'setMode', pageId: id, mode: 'pointer' },
    { type: 'setCount', pageId: id, count: 8 }, { type: 'setScroll', pageId: id, top: 300 },
  ] as const) views = reducePages(views, action, context);
  await s.saveNow(views);
  const loaded = storage(store).s.load().views;
  assert.deepEqual(loaded.views[id], { mode: 'pointer', recentCount: 40, pointerRadius: 8, scrollTop: 300, wallColumns: 0, cardHeight: 'medium', groupBy: 'tree', dateMode: 'author' });
  assert.equal(loaded.activePage, id);
  await s.saveNow({ ...views, activePage: 'detail:ghost#main' });
  assert.equal(storage(store).s.load().views.activePage, 'overview');
});

test('a selector for a worktree that disappeared is kept', async () => {
  const store = new MemoryStore();
  const { s } = storage(store);
  await s.saveNow(edit(initialViews()));
  const gone = { snapshot: { ...twelveRepositories(), repositories: [] } };
  const loaded = storage(store).s.load().views;
  assert.deepEqual(loaded.pages[0].sources, [{ repo: 'services/m02', worktree: 'wt' }]);
  assert.ok(reducePages(loaded, { type: 'select', pageId: 'page:a' }, gone).activePage === 'page:a');
});

test('corrupt or unknown stored data shows defaults, keeps the old data and pauses writes until reset', async () => {
  for (const bad of [{ version: 2, pages: [] }, 'nonsense', { version: 1, pages: [{ id: 1 }] },
    { ...initialViews(), order: ['overview'] }]) {
    const store = new MemoryStore();
    store.values.set(viewsKey('file:///work/one'), bad);
    const { s } = storage(store);
    const result = s.load();
    assert.deepEqual(result.views, initialViews());
    assert.ok(result.error, `error reported for ${JSON.stringify(bad)}`);
    await s.saveNow(edit(initialViews()));
    s.saveLater(initialViews());
    await s.flush();
    assert.deepEqual(store.values.get(viewsKey('file:///work/one')), bad, 'old data preserved');
    await s.reset();
    assert.equal(store.values.has(viewsKey('file:///work/one')), false);
    await s.saveNow(edit(initialViews()));
    assert.equal(storage(store).s.load().views.pages.length, 1, 'writes resume after reset');
  }
  assert.match(decodeViews({ version: 2 }).error ?? '', /migration/);
});

test('scroll/focus writes are debounced; edits are immediate; flush writes the latest state', async () => {
  const store = new MemoryStore();
  const { s, timers } = storage(store);
  const views = initialViews();
  s.saveLater(reducePages(views, { type: 'setScroll', pageId: 'overview', top: 10 }, context));
  s.saveLater(reducePages(views, { type: 'setScroll', pageId: 'overview', top: 20 }, context));
  assert.equal(store.writes, 0);
  timers.fire();
  await Promise.resolve();
  assert.equal(store.writes, 1);
  assert.equal(storage(store).s.load().views.views.overview.scrollTop, 20);
  s.saveLater(reducePages(views, { type: 'setScroll', pageId: 'overview', top: 30 }, context));
  await s.saveNow(edit(views));
  assert.equal(timers.pending.size, 0, 'an immediate save supersedes the pending debounce');
  s.saveLater(reducePages(views, { type: 'setScroll', pageId: 'overview', top: 40 }, context));
  await s.flush();
  assert.equal(storage(store).s.load().views.views.overview.scrollTop, 40);
});

test('reset clears only this root', async () => {
  const store = new MemoryStore();
  await storage(store, 'file:///one').s.saveNow(edit(initialViews()));
  await storage(store, 'file:///two').s.saveNow(edit(initialViews()));
  await storage(store, 'file:///one').s.reset();
  assert.equal(storage(store, 'file:///one').s.load().views.pages.length, 0);
  assert.equal(storage(store, 'file:///two').s.load().views.pages.length, 1);
});

test('a state that would not decode is never stored', async () => {
  const store = new MemoryStore();
  const { s } = storage(store);
  const broken = { ...initialViews(), order: ['overview'] } as SavedViews;
  assert.equal(await s.saveNow(broken), false);
  assert.equal(store.writes, 0);
  s.saveLater(broken);
  await s.flush();
  assert.equal(store.writes, 0);
});

test('wall layout is saved with the page; views saved before it read as the defaults', () => {
  let views = reducePages(initialViews(), { type: 'select', pageId: 'all-wall' }, context);
  views = reducePages(views, { type: 'setWallLayout', pageId: 'all-wall', columns: 3, height: 'large' }, context);
  assert.deepEqual([views.views['all-wall'].wallColumns, views.views['all-wall'].cardHeight], [3, 'large']);
  // Round-trips through storage decoding.
  assert.equal(decodeViews(structuredClone(views)).error, undefined);
  assert.equal(decodeViews(structuredClone(views)).views.views['all-wall'].wallColumns, 3);
  // Out-of-range or unknown values change nothing.
  for (const bad of [{ columns: 7, height: 'large' }, { columns: -1, height: 'large' }, { columns: 2, height: 'huge' }]) {
    const same = reducePages(views, { type: 'setWallLayout', pageId: 'all-wall', ...bad } as never, context);
    assert.equal(same, views);
  }
  // A view saved before the layout fields existed still loads, with the defaults.
  const old = structuredClone(views) as unknown as { views: Record<string, Record<string, unknown>> };
  delete old.views['all-wall'].wallColumns;
  delete old.views['all-wall'].cardHeight;
  const decoded = decodeViews(old);
  assert.equal(decoded.error, undefined);
  assert.deepEqual([decoded.views.views['all-wall'].wallColumns, decoded.views.views['all-wall'].cardHeight], [0, 'medium']);
  // A wrong stored value is still refused.
  const wrong = structuredClone(views) as unknown as { views: Record<string, Record<string, unknown>> };
  wrong.views['all-wall'].cardHeight = 'huge';
  assert.match(decodeViews(wrong).error ?? '', /cardHeight/);
});

// --- Guard: a write never replaces a stored payload this storage did not read ----------

const withGroup = (views: SavedViews) => reducePages(views, { type: 'saveGroup', name: 'basic', members: ['services/m01'] }, context);

test('a load traces whether the key was found and how many groups it holds', () => {
  const store = new MemoryStore();
  const lines: string[] = [];
  const log = (event: string, detail = '') => lines.push(`${event} ${detail}`.trim());
  const timers = new FakeTimers();
  new ViewStorage(store, 'file:///one', timers.set, timers.clear, log).load();
  assert.ok(lines.includes('views load found=no groups=0 error=none'), lines.join('\n'));
  seedStore(store, withGroup(initialViews()));
  lines.length = 0;
  new ViewStorage(store, 'file:///one', timers.set, timers.clear, log).load();
  assert.ok(lines.includes('views load found=yes groups=1 error=none'), lines.join('\n'));
});

// A synchronous seed for the store (MemoryStore.update is async but applies at once).
function seedStore(store: MemoryStore, views: SavedViews) {
  store.values.set(viewsKey('file:///one'), structuredClone(views));
}

test('a write is refused when the stored payload changed after this storage read it', async () => {
  const store = new MemoryStore();
  const lines: string[] = [];
  const log = (event: string, detail = '') => lines.push(`${event} ${detail}`.trim());
  const timers = new FakeTimers();
  const window1 = new ViewStorage(store, 'file:///one', timers.set, timers.clear, log);
  window1.load(); // nothing stored yet
  // Another window (or host) saves groups for the same root.
  const window2 = new ViewStorage(store, 'file:///one', timers.set, timers.clear);
  window2.load();
  await window2.saveNow(withGroup(initialViews()));
  // The first window now writes defaults: it must not replace the stored groups.
  assert.equal(await window1.saveNow(edit(initialViews())), false);
  assert.equal((store.values.get(viewsKey('file:///one')) as SavedViews).groups.length, 1);
  assert.ok(lines.some((line) => line.startsWith('views write refused')), lines.join('\n'));
});

test('an unreadable stored payload is never overwritten', async () => {
  const store = new MemoryStore();
  store.values.set(viewsKey('file:///one'), { version: 9, groups: [{ name: 'basic', members: [] }] });
  const before = structuredClone(store.values.get(viewsKey('file:///one')));
  const { s } = storage(store, 'file:///one');
  assert.ok(s.load().error);
  assert.equal(await s.saveNow(withGroup(initialViews())), false);
  assert.deepEqual(store.values.get(viewsKey('file:///one')), before);
});

test('ordinary saves by one storage keep working, and a reset lets writes resume after a refusal', async () => {
  const store = new MemoryStore();
  const { s } = storage(store, 'file:///one');
  s.load();
  assert.equal(await s.saveNow(withGroup(initialViews())), true);
  assert.equal(await s.saveNow(edit(withGroup(initialViews()))), true);
  assert.equal(storage(store, 'file:///one').s.load().views.groups.length, 1);
  // Someone else changes the payload: refused, until this root's views are reset.
  store.values.set(viewsKey('file:///one'), structuredClone(initialViews()));
  assert.equal(await s.saveNow(edit(initialViews())), false);
  await s.reset();
  assert.equal(await s.saveNow(edit(initialViews())), true);
});
