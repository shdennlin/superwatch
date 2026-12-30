/** Small explicit guards shared by stored-view decoding (U6) and page import (U7). */
import {
  BUILTIN_PAGES, NAME_MAX, RADIUS_LIMITS, RECENT_LIMITS, SOURCES_MAX,
  type PageView, type CardHeight, CARD_HEIGHTS, WALL_COLUMNS_MAX, GROUP_BY, type GroupBy, type SavedPage, type Sections, type Selector,
} from './model';
import { MAX_GROUPS, MAX_MEMBERS, validGroupName, validToken, type SavedGroup } from './groups';
import { DATE_MODES, type DateMode } from './dates';

export class PageDataError extends Error {
  constructor(readonly path: string, reason: string) {
    super(`${path}: ${reason}`);
    this.name = 'PageDataError';
  }
}

const fail = (path: string, reason: string): never => { throw new PageDataError(path, reason); };

export function record(value: unknown, path: string, keys: readonly string[]): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) fail(path, 'must be an object');
  const obj = value as Record<string, unknown>;
  for (const key of Object.keys(obj)) if (!keys.includes(key)) fail(`${path}.${key}`, 'unknown field');
  for (const key of keys) if (!Object.prototype.hasOwnProperty.call(obj, key)) fail(`${path}.${key}`, 'is required');
  return obj;
}

export function boundedString(value: unknown, path: string, max: number): string {
  if (typeof value !== 'string' || value.length === 0) fail(path, 'must be a nonempty string');
  if ([...(value as string)].length > max) fail(path, `must be at most ${max} characters`);
  if (/[\u0000-\u001f\u007f]/.test(value as string)) fail(path, 'must not contain control characters');
  return value as string;
}

export function count(value: unknown, path: string, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
    fail(path, `must be an integer in ${min}..${max}`);
  }
  return value as number;
}

export function boolean(value: unknown, path: string): boolean {
  if (typeof value !== 'boolean') fail(path, 'must be a boolean');
  return value as boolean;
}

export function list<T>(value: unknown, path: string, max: number, item: (v: unknown, p: string) => T): T[] {
  if (!Array.isArray(value)) fail(path, 'must be an array');
  if ((value as unknown[]).length > max) fail(path, `must have at most ${max} items`);
  return (value as unknown[]).map((v, i) => item(v, `${path}[${i}]`));
}

/** Root-relative POSIX occurrence path: `.` only for the root, no escapes. */
export function repoPath(value: unknown, path: string): string {
  const s = boundedString(value, path, 4096);
  if (s === '.') return s;
  if (s.startsWith('/') || s.includes('\\') || /^[A-Za-z]:/.test(s)
    || s.split('/').some((part) => part === '' || part === '.' || part === '..')) {
    fail(path, "must be '.' or a root-relative POSIX path without '..', backslashes or a leading slash");
  }
  return s;
}

export function dateMode(value: unknown, path: string): DateMode {
  if (!DATE_MODES.includes(value as DateMode)) fail(path, `must be one of ${DATE_MODES.join(', ')}`);
  return value as DateMode;
}

function groupBy(value: unknown, path: string): GroupBy {
  if (!GROUP_BY.includes(value as GroupBy)) fail(path, `must be one of ${GROUP_BY.join(', ')}`);
  return value as GroupBy;
}

/** A saved workspace group (see `groups.ts`). */
export function savedGroup(value: unknown, path: string): SavedGroup {
  const obj = record(value, path, ['name', 'members']);
  if (typeof obj.name !== 'string' || !validGroupName(obj.name)) fail(`${path}.name`, 'must be a group name (letters, digits, . _ -)');
  const members = list(obj.members, `${path}.members`, MAX_MEMBERS, (v, p) => {
    if (typeof v !== 'string' || !validToken(v)) fail(p, 'must be a repository path, path#worktree, basename or @group');
    return v as string;
  });
  if (!members.length) fail(`${path}.members`, 'must not be empty');
  return { name: obj.name as string, members };
}

export function selector(value: unknown, path: string): Selector {
  const obj = record(value, path, ['repo', 'worktree']);
  // `@name` shows a repository group (always the group's own checkouts).
  if (typeof obj.repo === 'string' && obj.repo.startsWith('@')) {
    if (!validGroupName(obj.repo.slice(1))) fail(`${path}.repo`, 'must name a group (letters, digits, . _ -)');
    if (obj.worktree !== null) fail(`${path}.worktree`, 'must be null for a group');
    return { repo: obj.repo, worktree: null };
  }
  const worktree = obj.worktree === null ? null : boundedString(obj.worktree, `${path}.worktree`, 256);
  if (worktree !== null && (worktree.includes('/') || worktree.includes('\\'))) {
    fail(`${path}.worktree`, 'must be a worktree registration label, not a path');
  }
  return { repo: repoPath(obj.repo, `${path}.repo`), worktree };
}

export function sections(value: unknown, path: string): Sections {
  const obj = record(value, path, ['status', 'graph', 'pointer']);
  return { status: boolean(obj.status, `${path}.status`), graph: boolean(obj.graph, `${path}.graph`), pointer: boolean(obj.pointer, `${path}.pointer`) };
}

export function mode(value: unknown, path: string): 'recent' | 'pointer' {
  if (value !== 'recent' && value !== 'pointer') fail(path, 'must be recent or pointer');
  return value as 'recent' | 'pointer';
}

const PAGE_KEYS = ['id', 'name', 'layout', 'sources', 'sections', 'mode', 'recentCount', 'pointerRadius', 'pinned'] as const;

export function savedPage(value: unknown, path: string): SavedPage {
  const obj = record(value, path, PAGE_KEYS);
  const layout = obj.layout;
  if (layout !== 'repository' && layout !== 'wall') fail(`${path}.layout`, 'must be repository or wall');
  const sources = list(obj.sources, `${path}.sources`, SOURCES_MAX, selector);
  if (sources.length === 0) fail(`${path}.sources`, 'must not be empty');
  if (layout === 'repository' && sources.length !== 1) fail(`${path}.sources`, 'a repository page has exactly one source');
  return {
    id: boundedString(obj.id, `${path}.id`, 256),
    name: boundedString(obj.name, `${path}.name`, NAME_MAX),
    layout: layout as SavedPage['layout'],
    sources,
    sections: sections(obj.sections, `${path}.sections`),
    mode: mode(obj.mode, `${path}.mode`),
    recentCount: count(obj.recentCount, `${path}.recentCount`, RECENT_LIMITS.min, RECENT_LIMITS.max),
    pointerRadius: count(obj.pointerRadius, `${path}.pointerRadius`, RADIUS_LIMITS.min, RADIUS_LIMITS.max),
    pinned: boolean(obj.pinned, `${path}.pinned`),
  };
}

/** Wall layout fields came later (2026-11-18): views saved before them have neither,
 * and read as the defaults. */
const VIEW_KEYS = ['mode', 'recentCount', 'pointerRadius', 'scrollTop'] as const;
const LATER_VIEW_KEYS = ['wallColumns', 'cardHeight', 'groupBy', 'dateMode'] as const;

export function pageView(value: unknown, path: string): PageView {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) fail(path, 'must be an object');
  const raw = value as Record<string, unknown>;
  const present = LATER_VIEW_KEYS.filter((key) => Object.prototype.hasOwnProperty.call(raw, key));
  const obj = record(value, path, [...VIEW_KEYS, ...present]);
  const height = obj.cardHeight ?? 'medium';
  if (!CARD_HEIGHTS.includes(height as CardHeight)) fail(`${path}.cardHeight`, `must be one of ${CARD_HEIGHTS.join(', ')}`);
  return {
    mode: mode(obj.mode, `${path}.mode`),
    recentCount: count(obj.recentCount, `${path}.recentCount`, RECENT_LIMITS.min, RECENT_LIMITS.max),
    pointerRadius: count(obj.pointerRadius, `${path}.pointerRadius`, RADIUS_LIMITS.min, RADIUS_LIMITS.max),
    scrollTop: count(obj.scrollTop, `${path}.scrollTop`, 0, 100_000_000),
    wallColumns: count(obj.wallColumns ?? 0, `${path}.wallColumns`, 0, WALL_COLUMNS_MAX),
    cardHeight: height as CardHeight,
    groupBy: groupBy(obj.groupBy ?? 'tree', `${path}.groupBy`),
    dateMode: dateMode(obj.dateMode ?? 'author', `${path}.dateMode`),
  };
}

export function builtinsFirst(order: readonly string[], path: string): void {
  BUILTIN_PAGES.forEach((id, i) => { if (order[i] !== id) fail(path, `must start with ${BUILTIN_PAGES.join(', ')}`); });
  if (new Set(order).size !== order.length) fail(path, 'must not repeat a page');
}
