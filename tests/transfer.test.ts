import assert from 'node:assert/strict';
import { test } from 'node:test';
import { initialViews, reducePages, type SavedViews } from '../src/pages/model';
import {
  applyImport, exportDocument, MAX_IMPORT_BYTES, parseImport, previewImport, TransferError,
} from '../src/pages/transfer';
import { twelveRepositories } from './ui/fixtures';

const snapshot = twelveRepositories();
const context = { snapshot };
const encode = (value: unknown) => new TextEncoder().encode(typeof value === 'string' ? value : JSON.stringify(value));
const page = (overrides: Record<string, unknown> = {}) => ({
  id: 'exported-page-1', name: 'Services', layout: 'wall',
  sources: [{ repo: 'services/m01', worktree: null }],
  sections: { status: true, graph: true, pointer: true },
  mode: 'recent', recentCount: 20, pointerRadius: 5, pinned: true,
  ...overrides,
});
const doc = (pages: unknown[] = [page()], extra: Record<string, unknown> = {}) =>
  ({ format: 'superwatch-pages', version: 1, pages, ...extra });

function withPages(): SavedViews {
  let views = initialViews();
  views = reducePages(views, { type: 'addPage', id: 'page:local-1', page: {
    name: 'Backend', layout: 'wall', sources: [{ repo: 'services/m01', worktree: null }, { repo: 'services/m02', worktree: 'wt' }],
    sections: { status: true, graph: false, pointer: true }, mode: 'pointer', recentCount: 30, pointerRadius: 7, pinned: true,
  } }, context);
  views = reducePages(views, { type: 'openDetail', checkoutId: 'services/m04#main' }, context);
  return reducePages(views, { type: 'setScroll', pageId: 'page:local-1', top: 999 }, context);
}

const rejects = (input: Uint8Array, pattern: RegExp) =>
  assert.throws(() => parseImport(input), (e: unknown) => e instanceof TransferError && pattern.test(e.message));

test('export contains only portable custom page definitions', () => {
  const exported = exportDocument(withPages());
  assert.deepEqual(exported, {
    format: 'superwatch-pages', version: 1,
    pages: [{
      id: 'exported-page-1', name: 'Backend', layout: 'wall',
      sources: [{ repo: 'services/m01', worktree: null }, { repo: 'services/m02', worktree: 'wt' }],
      sections: { status: true, graph: false, pointer: true },
      mode: 'pointer', recentCount: 30, pointerRadius: 7, pinned: true,
    }],
  });
  const text = JSON.stringify(exported);
  for (const forbidden of ['page:local-1', 'detail:', 'scroll', '/work/', 'oid', 'http', 'generation', 'activePage']) {
    assert.ok(!text.includes(forbidden), `export must not contain ${forbidden}`);
  }
});

test('an exported document round-trips through import', () => {
  const bytes = encode(exportDocument(withPages()));
  const parsed = parseImport(bytes);
  assert.deepEqual(parsed, exportDocument(withPages()));
});

test('invalid documents are rejected before any state change', () => {
  rejects(encode(doc([], { version: 2 })), /version 2.*migration/);
  rejects(encode({ ...doc(), format: 'other' }), /format/);
  rejects(new Uint8Array(MAX_IMPORT_BYTES + 1), /1 MiB/);
  rejects(new Uint8Array([0xff, 0xfe, 0x00]), /UTF-8/);
  rejects(encode('{"format":'), /JSON/);
  rejects(encode(doc(Array.from({ length: 101 }, (_, i) => page({ id: `p${i}` })))), /100/);
  rejects(encode(doc([page({ sources: Array.from({ length: 257 }, () => ({ repo: 'a', worktree: null })) })])), /256/);
  rejects(encode(doc([page(), page()])), /duplicate/);
  rejects(encode(doc([page({ layout: 'grid' })])), /layout/);
  rejects(encode(doc([page({ mode: 'all' })])), /mode/);
  rejects(encode(doc([page({ recentCount: 0 })])), /recentCount/);
  rejects(encode(doc([page({ recentCount: 1001 })])), /recentCount/);
  rejects(encode(doc([page({ pointerRadius: -1 })])), /pointerRadius/);
  rejects(encode(doc([page({ pinned: 'yes' })])), /pinned/);
  rejects(encode(doc([page({ extra: 1 })])), /unknown field/);
  rejects(encode(doc([page()], { snapshot: {} })), /unknown field/);
  for (const repo of ['/abs/path', '../escape', 'a/../b', 'C:/windows', 'a\\b', '', 'a//b']) {
    rejects(encode(doc([page({ sources: [{ repo, worktree: null }] })])), /repo/);
  }
  rejects(encode(doc([page({ sources: [{ repo: 'a', worktree: '/tmp/checkout' }] })])), /worktree/);
  rejects(encode(doc([page({ sources: [{ repo: 'a' }] })])), /worktree/);
  rejects(encode(doc([page({ name: 'x'.repeat(121) })])), /name/);
  rejects(encode(doc([page({ layout: 'repository', sources: [{ repo: 'a', worktree: null }, { repo: 'b', worktree: null }] })])), /exactly one/);
});

test('HTML-like names stay plain text data', () => {
  const parsed = parseImport(encode(doc([page({ name: '<img src=x onerror=alert(1)>' })])));
  assert.equal(parsed.pages[0].name, '<img src=x onerror=alert(1)>');
});

test('the preview lists new pages and unresolved repositories and worktrees', () => {
  const parsed = parseImport(encode(doc([
    page({ id: 'a', name: 'Known' }),
    page({ id: 'b', name: 'Mixed', sources: [{ repo: 'services/m02', worktree: 'wt' }, { repo: 'gone/repo', worktree: null },
      { repo: 'services/m01', worktree: 'missing-wt' }] }),
  ])));
  const preview = previewImport(parsed, initialViews(), snapshot);
  assert.deepEqual(preview.pages.map((p) => p.name), ['Known', 'Mixed']);
  assert.deepEqual(preview.unresolved.map((u) => `${u.selector.repo}:${u.selector.worktree}`),
    ['gone/repo:null', 'services/m01:missing-wt']);
});

test('apply adds new IDs and unique names without overwriting; mappings rewrite selectors', () => {
  const views = withPages();
  const before = JSON.stringify(views);
  const parsed = parseImport(encode(doc([
    page({ id: 'x', name: 'Backend', sources: [{ repo: 'gone/repo', worktree: null }] }),
    page({ id: 'y', name: 'Overview', sources: [{ repo: 'services/m04', worktree: null }] }),
  ])));
  let n = 0;
  const next = applyImport(views, parsed, new Map([['gone/repo\u0000', { repo: 'tools/m07', worktree: null }]]), () => `page:import-${++n}`);
  assert.equal(JSON.stringify(views), before, 'the input state is not mutated');
  const added = next.pages.slice(1);
  assert.deepEqual(added.map((p) => [p.id, p.name]), [['page:import-1', 'Backend (2)'], ['page:import-2', 'Overview (2)']]);
  assert.deepEqual(added[0].sources, [{ repo: 'tools/m07', worktree: null }]);
  assert.equal(next.pages[0].name, 'Backend', 'existing page untouched');
  assert.deepEqual(next.order.slice(0, 2), ['overview', 'all-wall']);
  // Unmapped unresolved sources are kept (shown as unavailable), not dropped.
  let k = 0;
  const kept = applyImport(views, parsed, new Map(), () => `page:k${++k}`);
  assert.equal(kept.pages.length, 3, 'both documents pages added');
  // A colliding ID generator would add only part of the document: refused as a whole.
  assert.throws(() => applyImport(views, parsed, new Map(), () => 'page:same'), /nothing was imported/);
  assert.deepEqual(kept.pages[1].sources, [{ repo: 'gone/repo', worktree: null }]);
});

test('imports that would exceed the stored-page limit are rejected as a whole', () => {
  let views = initialViews();
  for (let i = 0; i < 99; i++) {
    views = reducePages(views, { type: 'addPage', id: `page:${i}`, page: {
      name: `P${i}`, layout: 'wall', sources: [{ repo: 'services/m01', worktree: null }],
      sections: { status: true, graph: true, pointer: true }, mode: 'recent', recentCount: 10, pointerRadius: 5, pinned: false,
    } }, context);
  }
  const parsed = parseImport(encode(doc([page({ id: 'a' }), page({ id: 'b', name: 'Other' })])));
  assert.throws(() => applyImport(views, parsed, new Map(), () => `page:new-${Math.random()}`), /limit of 100/);
  // The reducer refuses a 101st page too.
  const full = reducePages(views, { type: 'addPage', id: 'page:100', page: { ...parsed.pages[0], name: 'One more' } }, context);
  const capped = reducePages(full, { type: 'addPage', id: 'page:101', page: { ...parsed.pages[0], name: 'Too many' } }, context);
  assert.equal(capped.pages.length, 100);
});

test('disambiguated names stay within 120 code points', () => {
  const long = '名'.repeat(120);
  let views = initialViews();
  for (const id of ['page:a', 'page:b', 'page:c']) {
    views = reducePages(views, { type: 'addPage', id, page: {
      name: long, layout: 'wall', sources: [{ repo: 'services/m01', worktree: null }],
      sections: { status: true, graph: true, pointer: true }, mode: 'recent', recentCount: 10, pointerRadius: 5, pinned: false,
    } }, context);
  }
  assert.deepEqual(views.pages.map((p) => [...p.name].length), [120, 120, 120]);
  assert.ok(views.pages[1].name.endsWith(' (2)') && views.pages[2].name.endsWith(' (3)'));
});
