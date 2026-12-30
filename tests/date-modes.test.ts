import { expect, test } from 'bun:test';
import { commitDateSeconds, DATE_MODES, nextDateMode } from '../src/pages/dates';
import { defaultView, initialViews, reducePages, type SavedViews } from '../src/pages/model';
import { decodeViews } from '../src/pages/storage';
import { validateAction, type MessageContext } from '../src/messages';
import { twelveRepositories } from './ui/fixtures';

const commit = { time: 1_763_300_600, authorTime: 1_763_300_570 };

test('the date column cycles author, commit, age and back; author is the default', () => {
  expect(DATE_MODES).toEqual(['author', 'commit', 'age']);
  expect(nextDateMode('author')).toBe('commit');
  expect(nextDateMode('commit')).toBe('age');
  expect(nextDateMode('age')).toBe('author');
  expect(defaultView().dateMode).toBe('author');
});

test('author shows the author time; commit and age both measure from the commit time', () => {
  expect(commitDateSeconds(commit, 'author')).toBe(commit.authorTime);
  expect(commitDateSeconds(commit, 'commit')).toBe(commit.time);
  expect(commitDateSeconds(commit, 'age')).toBe(commit.time);
});

const snapshot = twelveRepositories();
const context = (views: SavedViews) => ({ snapshot, groups: [] });
const apply = (views: SavedViews, action: Parameters<typeof reducePages>[1]) => reducePages(views, action, context(views));

test('a date mode change applies to every page and becomes the default for new ones', () => {
  let views = apply(initialViews(), { type: 'addPage', id: 'page:date', page: {
    name: 'Dates', layout: 'wall', sources: [{ repo: 'services/m04', worktree: null }],
    sections: { status: true, graph: true, pointer: true }, mode: 'recent', recentCount: 10, pointerRadius: 5, pinned: false,
  } });
  views = apply(views, { type: 'openDetail', checkoutId: 'services/m04#main' });
  views = apply(views, { type: 'setDateMode', pageId: 'page:date', dateMode: 'age' });
  expect(views.dateMode).toBe('age');
  expect(views.views['page:date'].dateMode).toBe('age');
  expect(views.views.overview?.dateMode).toBe('age');
  expect(views.views['all-wall']?.dateMode).toBe('age');
  // A page opened later starts on the chosen mode.
  views = apply(views, { type: 'openDetail', checkoutId: 'services/m01#main' });
  expect(views.views['detail:services/m01#main'].dateMode).toBe('age');
  const same = apply(views, { type: 'setDateMode', pageId: 'page:date', dateMode: 'folder' as never });
  expect(same).toBe(views);
});

test('views saved before the date mode read as author dates', () => {
  const saved = structuredClone(initialViews()) as unknown as { views: Record<string, Record<string, unknown>> };
  saved.views.overview = { mode: 'recent', recentCount: 40, pointerRadius: 8, scrollTop: 0, wallColumns: 0, cardHeight: 'medium', groupBy: 'tree' };
  expect(decodeViews(saved).views.views.overview.dateMode).toBe('author');
  expect(decodeViews(saved).views.dateMode).toBe('author');
  expect(decodeViews({ ...saved, views: { ...saved.views }, dateMode: 'age' } as unknown as typeof saved).views.dateMode).toBe('age');
  saved.views.overview = { ...saved.views.overview, dateMode: 'folder' };
  expect(decodeViews(saved).error).toMatch(/dateMode/);
});

const messageContext: MessageContext = {
  generation: 4,
  pages: new Set(['overview', 'all-wall']),
  customPages: new Set(),
  checkouts: new Map([['root', new Set(['root-main'])]]),
};

test('a date mode request is one of the three names', () => {
  expect(validateAction({ type: 'setDateMode', pageId: 'overview', dateMode: 'commit' }, messageContext).kind).toBe('action');
  const bad = validateAction({ type: 'setDateMode', pageId: 'overview', dateMode: 'folder' }, messageContext);
  expect(bad.kind).toBe('rejected');
});
