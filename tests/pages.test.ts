import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  BUILTIN_PAGES, detailId, initialViews, presentPages, reducePages, restoreViews,
  type PageContext, type SavedViews,
} from '../src/pages/model';
import { twelveRepositories } from './ui/fixtures';

const snapshot = twelveRepositories();
const context: PageContext = { snapshot };
const apply = (views: SavedViews, ...actions: Parameters<typeof reducePages>[1][]) =>
  actions.reduce((v, action) => reducePages(v, action, context), views);
const open = (checkoutId: string) => ({ type: 'openDetail' as const, checkoutId });

test('the initial page is Overview and All Wall is always available', () => {
  const views = initialViews();
  assert.equal(views.activePage, 'overview');
  assert.deepEqual(views.order, [...BUILTIN_PAGES]);
  assert.deepEqual(presentPages(views, context).tabs.map((t) => t.label), ['Overview', 'All Wall']);
});

test('a repository detail opens once on demand and is selected', () => {
  const views = apply(initialViews(), open('services/m04#main'), { type: 'select', pageId: 'overview' }, open('services/m04#main'));
  assert.deepEqual(views.order, ['overview', 'all-wall', detailId('services/m04#main')]);
  assert.equal(views.activePage, detailId('services/m04#main'));
  assert.equal(views.views[detailId('services/m04#main')].mode, 'recent', 'repo detail first defaults to recent');
  assert.equal(views.views[detailId('services/m04#main')].recentCount, 20);
  assert.equal(views.views[detailId('services/m04#main')].pointerRadius, 5);
  // Detail IDs are derived from registered checkout identity, not basenames.
  const tools = apply(views, open('services/m03/script/tools#main'));
  assert.ok(tools.order.includes('detail:services/m03/script/tools#main'));
});

test('unknown checkouts and worktrees never create tabs automatically', () => {
  const views = apply(initialViews(), open('nope#main'));
  assert.deepEqual(views.order, [...BUILTIN_PAGES]);
  // A worktree only gets a tab when explicitly opened.
  assert.ok(!initialViews().order.some((id) => id.includes('worktree')));
  const wt = apply(initialViews(), open('services/m02#worktree/wt'));
  assert.equal(presentPages(wt, context).tabs.at(-1)?.label, 'services/m02 · worktree wt');
});

test('the root page has no pointer mode; other modes keep separate counts', () => {
  let views = apply(initialViews(), open('.#main'), { type: 'setMode', pageId: detailId('.#main'), mode: 'pointer' });
  assert.equal(views.views[detailId('.#main')].mode, 'recent', 'root stays recent');
  assert.equal(presentPages(views, context).tabs.at(-1)?.pointerMode, false);
  const id = detailId('services/m04#main');
  views = apply(views, open('services/m04#main'),
    { type: 'setCount', pageId: id, count: 40 },
    { type: 'setMode', pageId: id, mode: 'pointer' },
    { type: 'setCount', pageId: id, count: 8 });
  assert.deepEqual(
    [views.views[id].mode, views.views[id].recentCount, views.views[id].pointerRadius], ['pointer', 40, 8],
    'switching modes never reinterprets 20 as a ±20 radius');
  views = apply(views, { type: 'setMode', pageId: id, mode: 'recent' });
  assert.equal(views.views[id].recentCount, 40);
  // Bounds: recent 1..1000, radius 0..1000; out-of-range values are ignored.
  const bounded = apply(views, { type: 'setCount', pageId: id, count: 0 }, { type: 'setCount', pageId: id, count: 5000 });
  assert.equal(bounded.views[id].recentCount, 40);
  const zero = apply(views, { type: 'setMode', pageId: id, mode: 'pointer' }, { type: 'setCount', pageId: id, count: 0 });
  assert.equal(zero.views[id].pointerRadius, 0);
});

test('next and previous follow visible order with wrap-around', () => {
  const views = apply(initialViews(), open('services/m01#main'), open('services/m02#main'));
  const order = views.order;
  let v = apply(views, { type: 'select', pageId: order[order.length - 1] }, { type: 'navigate', direction: 1 });
  assert.equal(v.activePage, 'overview', 'wraps to the first page');
  v = apply(v, { type: 'navigate', direction: -1 });
  assert.equal(v.activePage, order[order.length - 1], 'wraps backwards');
  v = apply(v, { type: 'navigate', direction: -1 });
  assert.equal(v.activePage, order[order.length - 2]);
});

test('closing the active detail selects a valid neighbour; built-ins cannot be closed', () => {
  const a = detailId('services/m01#main');
  const b = detailId('services/m02#main');
  const c = detailId('services/m03#main');
  let views = apply(initialViews(), open('services/m01#main'), open('services/m02#main'), open('services/m03#main'),
    { type: 'select', pageId: b }, { type: 'close', pageId: b });
  assert.equal(views.activePage, c, 'the next tab takes over');
  views = apply(views, { type: 'close', pageId: c });
  assert.equal(views.activePage, a, 'the last tab falls back to its left neighbour');
  views = apply(views, { type: 'close', pageId: 'overview' }, { type: 'close', pageId: 'all-wall' });
  assert.deepEqual(views.order.slice(0, 2), [...BUILTIN_PAGES]);
  assert.equal(views.views[b], undefined, 'a closed detail forgets its view state');
});

test('pinning moves a detail before unpinned ones; reorder keeps built-ins first', () => {
  const a = detailId('services/m01#main');
  const b = detailId('services/m02#main');
  let views = apply(initialViews(), open('services/m01#main'), open('services/m02#main'), { type: 'pin', pageId: b, pinned: true });
  assert.deepEqual(views.order, ['overview', 'all-wall', b, a]);
  assert.deepEqual(views.pinned, [b]);
  views = apply(views, { type: 'reorder', pageId: a, index: 0 });
  assert.deepEqual(views.order.slice(0, 2), [...BUILTIN_PAGES], 'built-ins stay first');
  views = apply(views, { type: 'pin', pageId: b, pinned: false }, { type: 'reorder', pageId: b, index: 3 });
  assert.deepEqual(views.order, ['overview', 'all-wall', a, b]);
});

test('scroll is remembered per page', () => {
  const views = apply(initialViews(), { type: 'setScroll', pageId: 'all-wall', top: 480 });
  assert.equal(views.views['all-wall'].scrollTop, 480);
});

test('reopening restores the last valid page, otherwise Overview; vanished repos stay as unavailable tabs', () => {
  const saved = apply(initialViews(), open('services/m04#main'));
  assert.equal(restoreViews(saved).activePage, detailId('services/m04#main'));
  const broken = { ...saved, activePage: 'detail:ghost#main' };
  assert.equal(restoreViews(broken).activePage, 'overview');
  // The repository disappears from the snapshot: the tab stays, marked unavailable.
  const gone = { snapshot: { ...snapshot, repositories: snapshot.repositories.filter((r) => r.id !== 'services/m04') } };
  const tab = presentPages(saved, gone).tabs.find((t) => t.id === detailId('services/m04#main'));
  assert.equal(tab?.available, false);
  assert.ok(saved.order.includes(detailId('services/m04#main')));
});

test('reducer updates are immutable', () => {
  const before = initialViews();
  const frozen = JSON.stringify(before);
  apply(before, open('services/m01#main'), { type: 'setScroll', pageId: 'overview', top: 9 });
  assert.equal(JSON.stringify(before), frozen);
});

// ---- U5: custom pages and All Wall --------------------------------------------
import { resolveSelector, selectorFor, visibleHistoryKeys, type SavedPage } from '../src/pages/model';

const ids = () => { let n = 0; return () => `page:test-${++n}`; };
const draft = (overrides: Partial<SavedPage> = {}): Omit<SavedPage, 'id'> => ({
  name: 'Services', layout: 'wall',
  sources: [{ repo: 'services/m01', worktree: null }, { repo: 'services/m02', worktree: 'wt' }],
  sections: { status: true, graph: true, pointer: true },
  mode: 'recent', recentCount: 10, pointerRadius: 5, pinned: false,
  ...overrides,
});

test('All Wall needs every repository with a readable checkout, root and nesting included', () => {
  const views = apply(initialViews(), { type: 'select', pageId: 'all-wall' });
  const keys = visibleHistoryKeys(views, context);
  const expected = snapshot.repositories.filter((r) => r.checkouts.length > 0).map((r) => r.id);
  assert.deepEqual(keys.map((k) => k.repoId), expected);
  assert.ok(keys.every((k) => k.checkoutId.endsWith('#main')), 'worktrees are not automatic wall cards');
  // A detail tab closing changes nothing about the wall.
  const closed = apply(views, open('services/m04#main'), { type: 'close', pageId: detailId('services/m04#main') },
    { type: 'select', pageId: 'all-wall' });
  assert.deepEqual(visibleHistoryKeys(closed, context), keys);
});

test('wall pointer mode applies only where meaningful; the root stays recent', () => {
  const views = apply(initialViews(), { type: 'select', pageId: 'all-wall' }, { type: 'setMode', pageId: 'all-wall', mode: 'pointer' });
  const keys = visibleHistoryKeys(views, context);
  assert.equal(keys.find((k) => k.repoId === '.')?.mode, 'recent');
  assert.equal(keys.find((k) => k.repoId === 'services/m01')?.mode, 'pointer');
});

test('custom pages get generated IDs, unique names and are selected', () => {
  const next = ids();
  let views = apply(initialViews(), { type: 'addPage', page: draft(), id: next() });
  views = apply(views, { type: 'addPage', page: draft(), id: next() });
  assert.deepEqual(views.pages.map((p) => [p.id, p.name]), [['page:test-1', 'Services'], ['page:test-2', 'Services (2)']]);
  assert.equal(views.activePage, 'page:test-2');
  assert.deepEqual(views.order.slice(-2), ['page:test-1', 'page:test-2']);
  assert.deepEqual(presentPages(views, context).tabs.at(-1)?.kind, 'custom');
});

test('repository layout requires exactly one source; wall allows several', () => {
  const two = apply(initialViews(), { type: 'addPage', page: draft({ layout: 'repository' }), id: 'page:x' });
  assert.equal(two.pages.length, 0);
  const one = apply(initialViews(), { type: 'addPage', page: draft({ layout: 'repository', sources: [{ repo: 'services/m04', worktree: null }] }), id: 'page:x' });
  assert.equal(one.pages.length, 1);
  const none = apply(initialViews(), { type: 'addPage', page: draft({ sources: [] }), id: 'page:y' });
  assert.equal(none.pages.length, 0);
});

test('rename, edit and delete custom pages; built-ins and details are not custom', () => {
  let views = apply(initialViews(), { type: 'addPage', page: draft(), id: 'page:a' }, { type: 'addPage', page: draft({ name: 'Tools' }), id: 'page:b' });
  views = apply(views, { type: 'renamePage', pageId: 'page:a', name: 'Tools' });
  assert.equal(views.pages[0].name, 'Tools (2)', 'renames are disambiguated too');
  views = apply(views, { type: 'editPage', pageId: 'page:a', changes: { sections: { status: true, graph: false, pointer: false } } });
  assert.deepEqual(views.pages[0].sections, { status: true, graph: false, pointer: false });
  views = apply(views, { type: 'select', pageId: 'page:a' }, { type: 'deletePage', pageId: 'page:a' });
  assert.deepEqual(views.pages.map((p) => p.id), ['page:b']);
  assert.equal(views.activePage, 'page:b');
  assert.equal(views.views['page:a'], undefined);
  views = apply(views, { type: 'deletePage', pageId: 'overview' }, { type: 'deletePage', pageId: 'all-wall' });
  assert.deepEqual(views.order.slice(0, 2), [...BUILTIN_PAGES]);
});

test('sections: hidden graph requests nothing; hidden pointer keeps the pointer mode', () => {
  let views = apply(initialViews(), { type: 'addPage', page: draft(), id: 'page:a' });
  assert.equal(visibleHistoryKeys(views, context).length, 2);
  views = apply(views, { type: 'setMode', pageId: 'page:a', mode: 'pointer' },
    { type: 'editPage', pageId: 'page:a', changes: { sections: { status: true, graph: true, pointer: false } } });
  assert.equal(views.pages[0].mode, 'pointer', 'mode is saved on the page for export');
  assert.ok(visibleHistoryKeys(views, context).every((k) => k.mode === 'pointer'));
  views = apply(views, { type: 'editPage', pageId: 'page:a', changes: { sections: { status: true, graph: false, pointer: false } } });
  assert.deepEqual(visibleHistoryKeys(views, context), []);
});

test('selectors are portable: repository path plus worktree label, resolved against the snapshot', () => {
  assert.deepEqual(selectorFor(snapshot, 'services/m02#worktree/wt'), { repo: 'services/m02', worktree: 'wt' });
  assert.deepEqual(selectorFor(snapshot, '.#main'), { repo: '.', worktree: null });
  assert.equal(resolveSelector(snapshot, { repo: 'services/m02', worktree: 'wt' })?.checkout.id, 'services/m02#worktree/wt');
  assert.equal(resolveSelector(snapshot, { repo: 'services/m02', worktree: 'gone' }), null);
  assert.equal(resolveSelector(snapshot, { repo: 'tools/m12', worktree: null }), null, 'no readable checkout');
  // A custom repository page resolves its single source.
  const views = apply(initialViews(), { type: 'addPage', page: draft({ layout: 'repository', sources: [{ repo: 'services/m02', worktree: 'wt' }] }), id: 'page:r' });
  assert.deepEqual(visibleHistoryKeys(views, context).map((k) => k.checkoutId), ['services/m02#worktree/wt']);
});

test('repository pages read at least 300 recent rows; walls keep their own row count', () => {
  let views = apply(initialViews(), open('services/m04#main'));
  assert.equal(visibleHistoryKeys(views, context)[0].count, 300);
  // A larger saved count still wins.
  views = apply(views, { type: 'setCount', pageId: detailId('services/m04#main'), count: 500 });
  assert.equal(visibleHistoryKeys(views, context)[0].count, 500);
  views = apply(initialViews(), { type: 'addPage', page: draft({ layout: 'repository', sources: [{ repo: 'services/m01', worktree: null }] }), id: 'page:r' });
  assert.equal(visibleHistoryKeys(views, context)[0].count, 300);
  views = apply(views, { type: 'addPage', page: draft(), id: 'page:w' });
  assert.ok(visibleHistoryKeys(views, context).every((k) => k.count === 10));
});

test('close others keeps the chosen tab and pinned tabs, and shows the chosen one', () => {
  const a = detailId('services/m01#main');
  const b = detailId('services/m02#main');
  const c = detailId('services/m03#main');
  const d = detailId('services/m04#main');
  const opened = apply(initialViews(), open('services/m01#main'), open('services/m02#main'), open('services/m03#main'),
    open('services/m04#main'), { type: 'pin', pageId: a, pinned: true });

  const fromB = apply(opened, { type: 'closeOthers', pageId: b });
  assert.deepEqual(fromB.order, ['overview', 'all-wall', a, b]);
  assert.equal(fromB.activePage, b, 'the tab it was chosen on is shown');
  assert.equal(fromB.views[c], undefined, 'a closed detail forgets its view state');
  assert.equal(fromB.views[d], undefined);

  const fromOverview = apply(opened, { type: 'closeOthers', pageId: 'overview' });
  assert.deepEqual(fromOverview.order, ['overview', 'all-wall', a]);
  assert.equal(fromOverview.activePage, 'overview');
  assert.deepEqual(fromOverview.pinned, [a]);

  assert.equal(apply(opened, { type: 'closeOthers', pageId: 'detail:nope#main' }), opened, 'an unknown tab changes nothing');
});
