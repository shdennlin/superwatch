import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pageFlow, type EditorUI, type SourceItem } from '../src/pages/editor';
import type { Sections } from '../src/pages/model';
import { twelveRepositories } from './ui/fixtures';

const snapshot = twelveRepositories();

function fakeUI(answers: { name?: string; layout?: 'repository' | 'wall'; sources?: string[]; sections?: Sections }) {
  const seen: { sources?: SourceItem[]; many?: boolean; errors: string[] } = { errors: [] };
  const ui: EditorUI = {
    async inputName(initial, validate) {
      if (answers.name === undefined) return undefined;
      assert.equal(validate(''), 'Enter a page name');
      assert.equal(validate('x'.repeat(121)), 'Use at most 120 characters');
      return answers.name;
    },
    async pickLayout() { return answers.layout; },
    async pickSources(items, many) { seen.sources = items; seen.many = many; return answers.sources; },
    async pickSections() { return answers.sections; },
    error(message) { seen.errors.push(message); },
  };
  return { ui, seen };
}

const allSections = { status: true, graph: true, pointer: true };

test('a new wall page stores portable selectors chosen from registered checkouts', async () => {
  const { ui, seen } = fakeUI({ name: 'Backend', layout: 'wall',
    sources: ['services/m01#main', 'services/m02#worktree/wt'], sections: allSections });
  const draft = await pageFlow(ui, snapshot);
  assert.deepEqual(draft, {
    name: 'Backend', layout: 'wall',
    sources: [{ repo: 'services/m01', worktree: null }, { repo: 'services/m02', worktree: 'wt' }],
    sections: allSections, mode: 'recent', recentCount: 10, pointerRadius: 5, pinned: false,
  });
  assert.equal(seen.many, true);
  // Every main checkout and every registered worktree is offered; no personal templates.
  const offered = seen.sources!.map((s) => s.id);
  assert.ok(offered.includes('services/m02#worktree/wt'));
  assert.ok(offered.includes('.#main'));
  assert.ok(!offered.some((id) => id.startsWith('tools/m12')), 'occurrences without a checkout are not offered');
});

test('a repository page picks exactly one source', async () => {
  const { ui, seen } = fakeUI({ name: 'API', layout: 'repository', sources: ['services/m04#main'], sections: allSections });
  const draft = await pageFlow(ui, snapshot);
  assert.equal(seen.many, false);
  assert.deepEqual(draft?.sources, [{ repo: 'services/m04', worktree: null }]);
  assert.equal(draft?.recentCount, 20);
});

test('an empty wall selection is an error, and cancelling any step changes nothing', async () => {
  const empty = fakeUI({ name: 'Nothing', layout: 'wall', sources: [], sections: allSections });
  assert.equal(await pageFlow(empty.ui, snapshot), undefined);
  assert.match(empty.seen.errors[0], /at least one/);
  for (const answers of [{}, { name: 'x' }, { name: 'x', layout: 'wall' as const },
    { name: 'x', layout: 'wall' as const, sources: ['.#main'] }]) {
    assert.equal(await pageFlow(fakeUI(answers).ui, snapshot), undefined);
  }
});

test('editing preselects the existing page and keeps its view settings', async () => {
  const existing = { id: 'page:a', name: 'Old', layout: 'wall' as const, sources: [{ repo: 'services/m01', worktree: null }],
    sections: allSections, mode: 'pointer' as const, recentCount: 30, pointerRadius: 7, pinned: true };
  const { ui, seen } = fakeUI({ name: 'New', layout: 'wall', sources: ['services/m01#main', 'tools/m07#main'],
    sections: { status: true, graph: false, pointer: true } });
  const draft = await pageFlow(ui, snapshot, existing);
  assert.equal(seen.sources!.find((s) => s.id === 'services/m01#main')?.picked, true);
  assert.deepEqual([draft?.mode, draft?.recentCount, draft?.pointerRadius, draft?.pinned], ['pointer', 30, 7, true]);
  assert.deepEqual(draft?.sections, { status: true, graph: false, pointer: true });
});
