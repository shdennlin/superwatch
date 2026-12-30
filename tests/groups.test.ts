import { expect, test } from 'bun:test';
import { groupsFromSetting, mergeGroups, resolveGroup, type RepoGroup } from '../src/pages/groups';
import { initialViews, pageSources, presentPages, reducePages, visibleHistoryKeys, type SavedViews } from '../src/pages/model';
import { decodeViews } from '../src/pages/storage';
import { memberItems, membersFor, sourceItems, validateGroupName } from '../src/pages/editor';
import { twelveRepositories } from './ui/fixtures';

const snapshot = twelveRepositories();
const ids = (name: string, groups: RepoGroup[]) => resolveGroup(snapshot, groups, name).members.map((m) => m.checkout.id);
const g = (name: string, members: string[], source: RepoGroup['source'] = 'workspace'): RepoGroup => ({ name, members, source });

test('the setting is read leniently; bad entries are reported, not fatal', () => {
  const { groups, problems } = groupsFromSetting({
    service: ['services/m01', 'm02', '@core', 7], 'bad name': ['x'], core: 'tools/m07', empty: [], ok: ['../escape', 'tools/m08'],
  });
  expect(groups.map((x) => [x.name, x.members])).toEqual([['service', ['services/m01', 'm02', '@core']], ['empty', []], ['ok', ['tools/m08']]]);
  expect(problems).toEqual(['group service: some members were ignored', 'group name "bad name" is not allowed',
    'group core must list members', 'group ok: some members were ignored']);
  expect(groupsFromSetting(['x']).problems).toEqual(['superwatch.repoGroups must be an object']);
  expect(groupsFromSetting(undefined)).toEqual({ groups: [], problems: [] });
});

test('workspace groups override settings groups of the same name and come first', () => {
  const merged = mergeGroups([{ name: 'b', members: ['tools/m08'] }], [g('a', ['.'], 'settings'), g('b', ['tools/m09'], 'settings')]);
  expect(merged.map((x) => [x.name, x.source, x.members])).toEqual([['b', 'workspace', ['tools/m08']], ['a', 'settings', ['.']]]);
});

test('members resolve by path, unique basename, worktree and nested group; cycles and duplicates are ignored', () => {
  const groups = [
    g('service', ['services/m01', 'm03', 'services/m02#wt', '@core', 'services/m01', 'nope', 'tools/m99']),
    g('core', ['tools/m07', '@service']),
  ];
  expect(ids('service', groups)).toEqual(['services/m01#main', 'services/m03#main', 'services/m02#worktree/wt', 'tools/m07#main']);
  expect(resolveGroup(snapshot, groups, 'service').unresolved).toEqual(['nope', 'tools/m99']);
  expect(resolveGroup(snapshot, groups, 'missing').unresolved).toEqual(['@missing']);
  // `tools` is the basename of services/m03/script/tools only, so it resolves.
  expect(ids('t', [g('t', ['tools'])])).toEqual(['services/m03/script/tools#main']);
});

const context = (views: SavedViews, settings: RepoGroup[] = []) => ({ snapshot, groups: mergeGroups(views.groups, settings) });
const apply = (views: SavedViews, action: Parameters<typeof reducePages>[1]) => reducePages(views, action, context(views));

test('groups are saved, renamed (pages follow) and deleted; invalid ones change nothing', () => {
  let views = apply(initialViews(), { type: 'saveGroup', name: 'service', members: ['services/m01', 'm03'] });
  views = apply(views, { type: 'addPage', id: 'page:w', page: { name: 'Svc', layout: 'wall', sources: [{ repo: '@service', worktree: null }],
    sections: { status: true, graph: true, pointer: true }, mode: 'recent', recentCount: 10, pointerRadius: 5, pinned: false } });
  expect(views.groups).toEqual([{ name: 'service', members: ['services/m01', 'm03'] }]);
  for (const bad of [{ name: 'a b', members: ['.'] }, { name: 'x', members: [] }, { name: 'x', members: ['/etc'] }, { name: 'x', members: ['@x'] }]) {
    expect(apply(views, { type: 'saveGroup', ...bad })).toBe(views);
  }
  views = apply(views, { type: 'saveGroup', name: 'svc', members: ['services/m01'], previous: 'service' });
  expect(views.groups.map((x) => x.name)).toEqual(['svc']);
  expect(views.pages[0].sources).toEqual([{ repo: '@svc', worktree: null }]);
  views = apply(views, { type: 'deleteGroup', name: 'svc' });
  expect(views.groups).toEqual([]);
});

test('a wall page showing @group expands to its checkouts, also for history requests', () => {
  let views = apply(initialViews(), { type: 'saveGroup', name: 'service', members: ['services/m01', 'm03'] });
  views = apply(views, { type: 'addPage', id: 'page:w', page: { name: 'Svc', layout: 'wall',
    sources: [{ repo: '@service', worktree: null }, { repo: 'services/m01', worktree: null }, { repo: '@gone', worktree: null }],
    sections: { status: true, graph: true, pointer: true }, mode: 'recent', recentCount: 10, pointerRadius: 5, pinned: false } });
  const sources = pageSources(snapshot, views.pages[0].sources, context(views).groups);
  expect(sources.map((x) => [x.label, x.found?.checkout.id ?? null])).toEqual([
    ['services/m01', 'services/m01#main'], ['services/m03', 'services/m03#main'], ['@gone', null]]);
  expect(visibleHistoryKeys(views, context(views)).map((k) => k.checkoutId)).toEqual(['services/m01#main', 'services/m03#main']);
  // A settings group works the same way.
  const settings = [g('gone', ['tools/m08'], 'settings')];
  expect(visibleHistoryKeys(views, context(views, settings)).map((k) => k.checkoutId)).toContain('tools/m08#main');
});

test('views saved before groups load with none; a bad saved group is refused; group-by is saved', () => {
  let views = apply(initialViews(), { type: 'saveGroup', name: 'service', members: ['services/m01'] });
  // The removed grouping can no longer be chosen, but a view saved with it still reads.
  expect(apply(views, { type: 'setGroupBy', pageId: 'overview', groupBy: 'attention' })).toBe(views);
  views = apply(views, { type: 'setGroupBy', pageId: 'overview', groupBy: 'feature' });
  const round = decodeViews(structuredClone(views));
  expect(round.error).toBeUndefined();
  expect(round.views.groups).toEqual(views.groups);
  expect(round.views.views.overview.groupBy).toBe('feature');
  const stored = structuredClone(views);
  stored.views.overview.groupBy = 'attention';
  expect(decodeViews(stored).error).toBeUndefined();
  const old = structuredClone(views) as unknown as Record<string, unknown>;
  delete old.groups;
  expect(decodeViews(old).views.groups).toEqual([]);
  expect(decodeViews(old).error).toBeUndefined();
  const bad = structuredClone(views) as unknown as { groups: unknown[] };
  bad.groups = [{ name: 'service', members: ['../x'] }];
  expect(decodeViews(bad).error).toMatch(/groups\[0\]\.members\[0\]/);
  expect(apply(views, { type: 'setGroupBy', pageId: 'overview', groupBy: 'nope' as never })).toBe(views);
  // Features are for the Overview, which lists worktrees; the walls refuse them.
  const byFeature = apply(views, { type: 'setGroupBy', pageId: 'overview', groupBy: 'feature' });
  expect(decodeViews(structuredClone(byFeature)).views.views.overview.groupBy).toBe('feature');
  expect(apply(views, { type: 'setGroupBy', pageId: 'all-wall', groupBy: 'feature' })).toBe(views);
});

test('editor: walls offer groups, repository pages do not; members keep unknown tokens', () => {
  const groups = [g('service', ['services/m01', 'gone-repo', '@core']), g('core', ['tools/m07'], 'settings')];
  expect(sourceItems(snapshot, undefined, groups).slice(0, 2).map((i) => [i.id, i.description]))
    .toEqual([['@service', 'group · 2 checkouts'], ['@core', 'group · 1 checkout · from settings']]);
  const items = memberItems(snapshot, groups, groups[0]);
  expect(items.filter((i) => i.picked).map((i) => i.id)).toEqual(['@core', 'services/m01#main', 'token:gone-repo']);
  expect(items.some((i) => i.id === '@service')).toBe(false);
  expect(membersFor(snapshot, ['@core', 'services/m02#worktree/wt', 'token:gone-repo'])).toEqual(['@core', 'services/m02#wt', 'gone-repo']);
  expect(validateGroupName('service', groups)).toMatch(/already exists/);
  expect(validateGroupName('core', groups)).toBeUndefined(); // a settings group may be shadowed
  expect(validateGroupName('-x', groups)).toMatch(/letters/);
});

test('nested groups expand each group once: a deep diamond resolves at once', () => {
  // g0 -> g1a, g1b; each level's two groups both name the next two: 2^depth paths.
  const depth = 40;
  const groups: RepoGroup[] = [];
  for (let i = 0; i < depth; i++) {
    for (const side of ['a', 'b']) {
      const next = i + 1 < depth ? [`@g${i + 1}a`, `@g${i + 1}b`] : ['services/m01'];
      groups.push(g(`g${i}${side}`, next, 'settings'));
    }
  }
  const started = performance.now();
  expect(ids('g0a', groups)).toEqual(['services/m01#main']);
  expect(performance.now() - started).toBeLessThan(200);
});

test('hidden columns are saved; views with old attention rules still read; bad values are refused', () => {
  const views = apply(initialViews(), { type: 'setHiddenColumns', columns: ['pr', 'pointer'] });
  expect(views.hiddenColumns).toEqual(['pointer', 'pr']);
  expect(apply(views, { type: 'setHiddenColumns', columns: ['repository'] })).toBe(views);
  const round = decodeViews({ ...structuredClone(views), attention: ['changes', 'pointer'] });
  expect([round.error, round.views.hiddenColumns]).toEqual([undefined, ['pointer', 'pr']]);
  const old = structuredClone(views) as unknown as Record<string, unknown>;
  delete old.hiddenColumns;
  expect(decodeViews(old).views.hiddenColumns).toEqual([]);
  const bad = structuredClone(views) as unknown as Record<string, unknown>;
  bad.hiddenColumns = ['repository'];
  expect(decodeViews(bad).error).toMatch(/hiddenColumns\[0\]/);
});

test('group and member order are saved, validated and applied to the presented groups', () => {
  const settings = [g('alpha', ['tools/m08'], 'settings'), g('beta', ['tools/m09'], 'settings')];
  let views = apply(initialViews(), { type: 'saveGroup', name: 'mine', members: ['.'] });
  views = apply(views, { type: 'orderGroups', names: ['beta', 'mine'] });
  views = apply(views, { type: 'orderMembers', section: 'group:mine', ids: ['tools/m08#main', '.#main'] });
  expect(presentPages(views, context(views, settings)).groups.map((x) => x.name)).toEqual(['beta', 'mine', 'alpha']);
  expect(presentPages(views, context(views, settings)).memberOrder).toEqual({ 'group:mine': ['tools/m08#main', '.#main'] });
  for (const bad of [{ type: 'orderGroups', names: ['a b'] }, { type: 'orderMembers', section: 'tree', ids: [] },
    { type: 'orderMembers', section: 'group:x', ids: [''] }]) {
    expect(apply(views, bad as never)).toBe(views);
  }
  const round = decodeViews(structuredClone(views));
  expect([round.error, round.views.groupOrder, round.views.memberOrder]).toEqual([undefined, ['beta', 'mine'], { 'group:mine': ['tools/m08#main', '.#main'] }]);
  const old = structuredClone(views) as unknown as Record<string, unknown>;
  delete old.groupOrder;
  delete old.memberOrder;
  expect([decodeViews(old).views.groupOrder, decodeViews(old).views.memberOrder]).toEqual([[], {}]);
  const bad = structuredClone(views) as unknown as Record<string, unknown>;
  bad.memberOrder = { nope: [] };
  expect(decodeViews(bad).error).toMatch(/memberOrder/);
});

test('Overview column widths are saved, cleared with null, read from older views as none, and bounded', () => {
  let views = apply(initialViews(), { type: 'setColumnWidth', column: 'branch', width: 120 });
  views = apply(views, { type: 'setColumnWidth', column: 'repository', width: 300 });
  expect(views.columnWidths).toEqual({ branch: 120, repository: 300 });
  views = apply(views, { type: 'setColumnWidth', column: 'repository', width: null });
  expect(views.columnWidths).toEqual({ branch: 120 });
  for (const bad of [{ column: 'nope', width: 100 }, { column: 'branch', width: 39 }, { column: 'branch', width: 801 }, { column: 'branch', width: 100.5 }]) {
    expect(apply(views, { type: 'setColumnWidth', ...bad })).toBe(views);
  }
  const round = decodeViews(structuredClone(views));
  expect([round.error, round.views.columnWidths]).toEqual([undefined, { branch: 120 }]);
  const old = structuredClone(views) as unknown as Record<string, unknown>;
  delete old.columnWidths;
  expect([decodeViews(old).error, decodeViews(old).views.columnWidths]).toEqual([undefined, {}]);
  const bad = structuredClone(views) as unknown as Record<string, unknown>;
  bad.columnWidths = { branch: 5000 };
  expect(decodeViews(bad).error).toMatch(/columnWidths\.branch/);
});

test('the Overview column order is saved, read from older views as the built-in order, and must be a full order', () => {
  const built = ['branch', 'status', 'upstream', 'base', 'pointer', 'ci', 'openPr', 'pr', 'updated'];
  const reversed = [...built].reverse();
  const views = apply(initialViews(), { type: 'setColumnOrder', columns: reversed });
  // Open PR is saved right before Last PR, whatever order the user sent.
  const paired = ['updated', 'openPr', 'pr', 'ci', 'pointer', 'base', 'upstream', 'status', 'branch'];
  expect(views.columnOrder).toEqual(paired);
  expect(apply(views, { type: 'setColumnOrder', columns: built.slice(1) })).toBe(views);
  expect(apply(views, { type: 'setColumnOrder', columns: [...built.slice(1), 'nope'] })).toBe(views);
  const round = decodeViews(structuredClone(views));
  expect([round.error, round.views.columnOrder]).toEqual([undefined, paired]);
  const old = structuredClone(views) as unknown as Record<string, unknown>;
  delete old.columnOrder;
  expect([decodeViews(old).error, decodeViews(old).views.columnOrder]).toEqual([undefined, built]);
  // An order saved before the CI column (2026-12-15) gets CI just before Open PR, and is otherwise kept.
  const before = structuredClone(views) as unknown as Record<string, unknown>;
  before.columnOrder = ['updated', 'openPr', 'pr', 'pointer', 'base', 'upstream', 'status', 'branch'];
  expect([decodeViews(before).error, decodeViews(before).views.columnOrder])
    .toEqual([undefined, ['updated', 'ci', 'openPr', 'pr', 'pointer', 'base', 'upstream', 'status', 'branch']]);
  const bad = structuredClone(views) as unknown as Record<string, unknown>;
  bad.columnOrder = [...built.slice(1), 'repository'];
  expect(decodeViews(bad).error).toMatch(/columnOrder/);
});
