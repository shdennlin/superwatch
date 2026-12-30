/** Page model: built-in pages, on-demand repository detail tabs and saved custom
 * pages, independent of live repository paths. Pure and immutable; used by the host
 * (the durable owner) and by the browser test harness. */
import type { Snapshot } from '../backend/contracts';
import { DATE_MODES, type DateMode } from './dates';
import { isColumnOrder, pairOpenPr } from './columns';
import { linkedName, selectorLabel, selectorName, groupOf, MAX_GROUPS, MAX_MEMBERS, MAX_ORDERED, orderGroups, resolveGroup, SECTION_KEY, validGroupName, validToken, type RepoGroup, type SavedGroup } from './groups';
import { checkoutTags } from './workspaces';

export type Selector = { repo: string; worktree: string | null };
export type Sections = { status: boolean; graph: boolean; pointer: boolean };
export type SavedPage = {
  id: string; name: string; layout: 'repository' | 'wall';
  sources: Selector[]; sections: Sections;
  mode: 'recent' | 'pointer'; recentCount: number; pointerRadius: number; pinned: boolean;
};
export type CardHeight = 'small' | 'medium' | 'large';
/** How the Overview and walls arrange repositories. */
export type GroupBy = 'tree' | 'groups' | 'attention' | 'feature' | 'workspace';
export const GROUP_BY: readonly GroupBy[] = ['tree', 'groups', 'attention', 'feature', 'workspace'];
/** What the control offers. `attention` (removed) and `workspace` (now part of `feature`)
 * are only read from stored views. */
const OFFERED = GROUP_BY.filter((option) => option !== 'attention' && option !== 'workspace');
/** A page's grouping choices. Features live mostly in worktrees, which only the Overview lists. */
export const groupByOptions = (pageId: string): readonly GroupBy[] =>
  (pageId === 'overview' ? OFFERED : OFFERED.filter((option) => option !== 'feature'));
export type PageView = {
  mode: 'recent' | 'pointer'; recentCount: number; pointerRadius: number; scrollTop: number;
  /** Wall layout: card columns (0 = as many as fit) and card height. */
  wallColumns: number; cardHeight: CardHeight;
  groupBy: GroupBy;
  /** Which time the repository's Date column shows. */
  dateMode: DateMode;
};
export const WALL_COLUMNS_MAX = 6;
export const CARD_HEIGHTS: readonly CardHeight[] = ['small', 'medium', 'large'];
export type SavedViews = {
  version: 1; pages: SavedPage[]; activePage: string;
  order: string[]; views: Record<string, PageView>;
  /** Pinned detail tabs (local only; custom pages carry their own `pinned`). */
  pinned: string[];
  /** The user's own repository groups (see `groups.ts`). */
  groups: SavedGroup[];
  /** Overview columns the user hid. */
  hiddenColumns: string[];
  /** The user's order of groups, and of checkouts within each section (by key). */
  groupOrder: string[];
  memberOrder: Record<string, string[]>;
  /** Overview column widths the user dragged, in pixels (absent: fit the content). */
  columnWidths: Record<string, number>;
  /** The Overview's column order: every hideable column once (Repository is always first). */
  columnOrder: string[];
  /** The date shown in the Date column on every page; a change applies to all pages. */
  dateMode: DateMode;
};
/** Overview columns that can be hidden (Repository always shows). */
export const HIDEABLE_COLUMNS = ['branch', 'status', 'upstream', 'base', 'pointer', 'ci', 'openPr', 'pr', 'updated'] as const;
/** Overview columns whose width can be set, and the allowed range in pixels. */
export const SIZABLE_COLUMNS = ['repository', ...HIDEABLE_COLUMNS] as const;
export const COLUMN_WIDTH = { min: 40, max: 800 } as const;
export const validColumnWidth = (width: unknown): width is number =>
  typeof width === 'number' && Number.isSafeInteger(width) && width >= COLUMN_WIDTH.min && width <= COLUMN_WIDTH.max;
export const BUILTIN_PAGES = ['overview', 'all-wall'] as const;

export const RECENT_LIMITS = { min: 1, max: 1000, initial: 20 } as const;
/** Wall cards show a compact mini graph by default. */
export const WALL_RECENT = 10;
/** A repository page reads at least this many recent rows and loads this many more
 * each time its table is scrolled to the end. */
export const REPO_PAGE_ROWS = 300;
/** Rows a wall card loads each time it is scrolled to its end. */
export const WALL_LOAD_ROWS = 50;
export const NAME_MAX = 120;
export const SOURCES_MAX = 256;
/** Custom pages per root; storage decoding enforces the same limit. */
export const MAX_PAGES = 100;
export const RADIUS_LIMITS = { min: 0, max: 1000, initial: 5 } as const;

export type PageAction =
  | { type: 'openDetail'; checkoutId: string }
  | { type: 'select'; pageId: string }
  | { type: 'close'; pageId: string }
  /** Close every unpinned repository tab but `pageId`, and show that page. */
  | { type: 'closeOthers'; pageId: string }
  /** Every repository tab that is not pinned; Overview, All Wall and custom pages stay. */
  | { type: 'closeAll' }
  | { type: 'pin'; pageId: string; pinned: boolean }
  | { type: 'reorder'; pageId: string; index: number }
  | { type: 'navigate'; direction: 1 | -1 }
  | { type: 'setMode'; pageId: string; mode: 'recent' | 'pointer' }
  | { type: 'setCount'; pageId: string; count: number }
  | { type: 'setScroll'; pageId: string; top: number }
  | { type: 'setWallLayout'; pageId: string; columns: number; height: CardHeight }
  | { type: 'addPage'; page: Omit<SavedPage, 'id'>; id: string }
  | { type: 'editPage'; pageId: string; changes: Partial<Pick<SavedPage, 'name' | 'layout' | 'sources' | 'sections'>> }
  | { type: 'renamePage'; pageId: string; name: string }
  | { type: 'deletePage'; pageId: string }
  | { type: 'setGroupBy'; pageId: string; groupBy: GroupBy }
  | { type: 'setDateMode'; pageId: string; dateMode: DateMode }
  /** Create or replace a workspace group; `previous` renames one. */
  | { type: 'saveGroup'; name: string; members: string[]; previous?: string }
  | { type: 'deleteGroup'; name: string }
  | { type: 'setHiddenColumns'; columns: string[] }
  /** `null` returns the column to fitting its content. */
  | { type: 'setColumnWidth'; column: string; width: number | null }
  | { type: 'setColumnOrder'; columns: string[] }
  | { type: 'orderGroups'; names: string[] }
  | { type: 'orderMembers'; section: string; ids: string[] };

export interface PageContext {
  snapshot: Snapshot | null;
  /** Workspace and settings groups merged (`mergeGroups`); absent means none. */
  groups?: readonly RepoGroup[];
}

export type TabView = {
  id: string; label: string; kind: 'builtin' | 'detail' | 'custom';
  pinned: boolean; closable: boolean; available: boolean;
  /** Whether pointer mode is meaningful (false for the root, which has no pointer). */
  pointerMode: boolean;
  repoId: string | null; checkoutId: string | null;
};
export type PagesView = {
  active: string; tabs: TabView[]; views: Record<string, PageView>; custom: SavedPage[];
  /** Saved views for this root could not be read (kept until an explicit reset). */
  storageError?: string | null;
  /** Workspace and settings groups, merged; settings problems in words. */
  groups: RepoGroup[];
  /** Overview columns hidden by the user. */
  hiddenColumns: string[];
  /** The user's order of checkouts within each section (groups come ordered). */
  memberOrder: Record<string, string[]>;
  /** Overview column widths in pixels (absent columns fit their content). */
  columnWidths: Record<string, number>;
  /** The Overview's column order (Repository always first). */
  columnOrder: string[];
  groupProblems?: string[];
};

const isBuiltin = (id: string) => (BUILTIN_PAGES as readonly string[]).includes(id);
export const detailId = (checkoutId: string) => `detail:${checkoutId}`;
const checkoutOf = (pageId: string) => (pageId.startsWith('detail:') ? pageId.slice('detail:'.length) : null);

export function defaultView(dateMode: DateMode = 'author'): PageView {
  return { mode: 'recent', recentCount: RECENT_LIMITS.initial, pointerRadius: RADIUS_LIMITS.initial, scrollTop: 0,
    wallColumns: 0, cardHeight: 'medium', groupBy: 'tree', dateMode };
}

export function initialViews(): SavedViews {
  return { version: 1, pages: [], activePage: 'overview', order: [...BUILTIN_PAGES], views: {}, pinned: [], groups: [],
    hiddenColumns: [], groupOrder: [], memberOrder: {}, columnWidths: {}, columnOrder: [...HIDEABLE_COLUMNS], dateMode: 'author' };
}

function findCheckout(snapshot: Snapshot | null, checkoutId: string) {
  for (const repo of snapshot?.repositories ?? []) {
    const checkout = repo.checkouts.find((c) => c.id === checkoutId);
    if (checkout) return { repo, checkout };
  }
  return null;
}

function view(views: SavedViews, id: string): PageView {
  const stored = views.views[id];
  if (stored) return stored;
  const page = views.pages.find((p) => p.id === id);
  if (page) return { ...defaultView(views.dateMode), mode: page.mode, recentCount: page.recentCount, pointerRadius: page.pointerRadius };
  return id === 'all-wall' ? { ...defaultView(views.dateMode), recentCount: WALL_RECENT } : defaultView(views.dateMode);
}

/** Portable selector for a registered checkout: repository path + worktree label. */
export function selectorFor(snapshot: Snapshot | null, checkoutId: string): Selector | null {
  const found = findCheckout(snapshot, checkoutId);
  if (!found) return null;
  return { repo: found.repo.relativePath, worktree: selectorName(found.checkout) };
}

/** The current checkout for a portable selector, or `null` if it is not available. */
export function resolveSelector(snapshot: Snapshot | null, selector: Selector) {
  const repo = snapshot?.repositories.find((r) => r.relativePath === selector.repo);
  if (!repo) return null;
  const checkout = selector.worktree === null
    ? repo.checkouts.find((c) => c.kind === 'main')
    : repo.checkouts.find((c) => selectorName(c) === selector.worktree);
  return checkout ? { repo, checkout } : null;
}

const BUILTIN_NAMES = ['Overview', 'All Wall'];

/** Disambiguate with " (N)", truncating the base so the result stays within NAME_MAX
 * code points (an overlong name would make stored views undecodable). */
function uniqueName(name: string, pages: readonly SavedPage[], except: string | null): string {
  const taken = new Set([...BUILTIN_NAMES, ...pages.filter((p) => p.id !== except).map((p) => p.name)]);
  if (!taken.has(name)) return name;
  for (let n = 2; ; n++) {
    const suffix = ` (${n})`;
    const base = [...name].slice(0, NAME_MAX - suffix.length).join('');
    if (!taken.has(`${base}${suffix}`)) return `${base}${suffix}`;
  }
}

function validPage(page: Omit<SavedPage, 'id'>): boolean {
  const name = page.name.trim();
  return name.length > 0 && [...name].length <= NAME_MAX
    && page.sources.length > 0 && page.sources.length <= SOURCES_MAX
    && (page.layout === 'wall' || page.sources.length === 1);
}

/** Built-ins first, then pinned tabs, then the rest, each group in its existing order. */
function normalizeOrder(order: string[], pinned: readonly string[], pages: readonly SavedPage[]): string[] {
  const isPinned = (id: string) => pinned.includes(id) || pages.some((p) => p.id === id && p.pinned);
  const rest = order.filter((id) => !isBuiltin(id));
  return [...BUILTIN_PAGES, ...rest.filter(isPinned), ...rest.filter((id) => !isPinned(id))];
}

function supportsPointer(views: SavedViews, pageId: string, context: PageContext): boolean {
  const checkoutId = checkoutOf(pageId);
  if (checkoutId) return findCheckout(context.snapshot, checkoutId)?.repo.pointer !== null;
  return views.pages.some((p) => p.id === pageId) || pageId === 'all-wall';
}

export function reducePages(views: SavedViews, action: PageAction, context: PageContext): SavedViews {
  const has = (id: string) => views.order.includes(id);
  const withView = (id: string, change: Partial<PageView>): SavedViews =>
    ({ ...views, views: { ...views.views, [id]: { ...view(views, id), ...change } } });
  switch (action.type) {
    case 'openDetail': {
      const id = detailId(action.checkoutId);
      if (has(id)) return { ...views, activePage: id };
      if (!findCheckout(context.snapshot, action.checkoutId)) return views;
      const order = normalizeOrder([...views.order, id], views.pinned, views.pages);
      return { ...views, order, activePage: id, views: { ...views.views, [id]: defaultView(views.dateMode) } };
    }
    case 'select':
      return has(action.pageId) ? { ...views, activePage: action.pageId } : views;
    case 'close': {
      if (!checkoutOf(action.pageId) || !has(action.pageId)) return views;
      const index = views.order.indexOf(action.pageId);
      const order = views.order.filter((id) => id !== action.pageId);
      const { [action.pageId]: _closed, ...rest } = views.views;
      const activePage = views.activePage === action.pageId
        ? order[Math.min(index, order.length - 1)] ?? 'overview'
        : views.activePage;
      return { ...views, order, views: rest, activePage, pinned: views.pinned.filter((id) => id !== action.pageId) };
    }
    case 'closeOthers': {
      if (!has(action.pageId)) return views;
      const closed = new Set(views.order.filter((id) => checkoutOf(id) && id !== action.pageId && !views.pinned.includes(id)));
      if (!closed.size) return views;
      return { ...views, activePage: action.pageId, order: views.order.filter((id) => !closed.has(id)),
        views: Object.fromEntries(Object.entries(views.views).filter(([id]) => !closed.has(id))) };
    }
    case 'closeAll': {
      const closed = new Set(views.order.filter((id) => checkoutOf(id) && !views.pinned.includes(id)));
      if (!closed.size) return views;
      return { ...views, activePage: closed.has(views.activePage) ? 'overview' : views.activePage,
        order: views.order.filter((id) => !closed.has(id)),
        views: Object.fromEntries(Object.entries(views.views).filter(([id]) => !closed.has(id))) };
    }
    case 'pin': {
      if (!has(action.pageId) || isBuiltin(action.pageId)) return views;
      if (checkoutOf(action.pageId)) {
        const pinned = action.pinned
          ? [...new Set([...views.pinned, action.pageId])]
          : views.pinned.filter((id) => id !== action.pageId);
        return { ...views, pinned, order: normalizeOrder(views.order, pinned, views.pages) };
      }
      const pages = views.pages.map((p) => (p.id === action.pageId ? { ...p, pinned: action.pinned } : p));
      return { ...views, pages, order: normalizeOrder(views.order, views.pinned, pages) };
    }
    case 'reorder': {
      if (!has(action.pageId) || isBuiltin(action.pageId)) return views;
      const without = views.order.filter((id) => id !== action.pageId);
      const index = Math.max(BUILTIN_PAGES.length, Math.min(action.index, without.length));
      without.splice(index, 0, action.pageId);
      return { ...views, order: normalizeOrder(without, views.pinned, views.pages) };
    }
    case 'navigate': {
      const index = views.order.indexOf(views.activePage);
      const next = (index + action.direction + views.order.length) % views.order.length;
      return { ...views, activePage: views.order[next] };
    }
    case 'setMode': {
      if (!has(action.pageId)) return views;
      if (action.mode === 'pointer' && !supportsPointer(views, action.pageId, context)) return views;
      const next = withView(action.pageId, { mode: action.mode });
      return syncPage(next, action.pageId);
    }
    case 'setCount': {
      if (!has(action.pageId) || !Number.isSafeInteger(action.count)) return views;
      const current = view(views, action.pageId);
      if (current.mode === 'recent') {
        if (action.count < RECENT_LIMITS.min || action.count > RECENT_LIMITS.max) return views;
        return syncPage(withView(action.pageId, { recentCount: action.count }), action.pageId);
      }
      if (action.count < RADIUS_LIMITS.min || action.count > RADIUS_LIMITS.max) return views;
      return syncPage(withView(action.pageId, { pointerRadius: action.count }), action.pageId);
    }
    case 'addPage': {
      if (!validPage(action.page) || has(action.id) || isBuiltin(action.id) || action.id.startsWith('detail:')) return views;
      if (views.pages.length >= MAX_PAGES) return views;
      const page: SavedPage = { ...action.page, id: action.id, name: uniqueName(action.page.name.trim(), views.pages, null) };
      const pages = [...views.pages, page];
      return { ...views, pages, order: normalizeOrder([...views.order, page.id], views.pinned, pages), activePage: page.id };
    }
    case 'editPage': {
      const existing = views.pages.find((p) => p.id === action.pageId);
      if (!existing) return views;
      const merged = { ...existing, ...action.changes };
      if (!validPage(merged)) return views;
      const updated = { ...merged, name: uniqueName(merged.name.trim(), views.pages, existing.id) };
      return { ...views, pages: views.pages.map((p) => (p.id === existing.id ? updated : p)) };
    }
    case 'renamePage': {
      const existing = views.pages.find((p) => p.id === action.pageId);
      const name = action.name.trim();
      if (!existing || name.length === 0 || [...name].length > NAME_MAX) return views;
      const renamed = { ...existing, name: uniqueName(name, views.pages, existing.id) };
      return { ...views, pages: views.pages.map((p) => (p.id === existing.id ? renamed : p)) };
    }
    case 'deletePage': {
      if (!views.pages.some((p) => p.id === action.pageId)) return views;
      const index = views.order.indexOf(action.pageId);
      const order = views.order.filter((id) => id !== action.pageId);
      const { [action.pageId]: _deleted, ...rest } = views.views;
      const activePage = views.activePage === action.pageId
        ? order[Math.min(index, order.length - 1)] ?? 'overview'
        : views.activePage;
      return { ...views, pages: views.pages.filter((p) => p.id !== action.pageId), order, views: rest, activePage };
    }
    case 'setGroupBy':
      if (!has(action.pageId) || !groupByOptions(action.pageId).includes(action.groupBy)) return views;
      return withView(action.pageId, { groupBy: action.groupBy });
    case 'saveGroup': {
      const members = [...new Set(action.members)];
      if (!validGroupName(action.name) || members.length === 0 || members.length > MAX_MEMBERS
        || !members.every(validToken) || members.includes(`@${action.name}`)) return views;
      const replaced = action.previous ?? action.name;
      const others = views.groups.filter((g) => g.name !== replaced && g.name !== action.name);
      if (others.length >= MAX_GROUPS) return views;
      const index = views.groups.findIndex((g) => g.name === replaced);
      const groups = [...others];
      groups.splice(index < 0 ? groups.length : Math.min(index, groups.length), 0, { name: action.name, members });
      // A rename carries pages that showed the old group along.
      const pages = action.previous && action.previous !== action.name
        ? views.pages.map((p) => ({ ...p, sources: p.sources.map((s) => (groupOf(s) === action.previous ? { repo: `@${action.name}`, worktree: null } : s)) }))
        : views.pages;
      return { ...views, groups, pages };
    }
    case 'deleteGroup':
      return views.groups.some((g) => g.name === action.name)
        ? { ...views, groups: views.groups.filter((g) => g.name !== action.name) }
        : views;
    case 'setHiddenColumns':
      if (!action.columns.every((c) => (HIDEABLE_COLUMNS as readonly string[]).includes(c))) return views;
      return { ...views, hiddenColumns: HIDEABLE_COLUMNS.filter((c) => action.columns.includes(c)) };
    case 'setColumnOrder':
      if (!isColumnOrder(action.columns, HIDEABLE_COLUMNS)) return views;
      return { ...views, columnOrder: pairOpenPr(action.columns) };
    case 'setColumnWidth': {
      if (!(SIZABLE_COLUMNS as readonly string[]).includes(action.column)) return views;
      if (action.width !== null && !validColumnWidth(action.width)) return views;
      const columnWidths = { ...views.columnWidths };
      if (action.width === null) delete columnWidths[action.column];
      else columnWidths[action.column] = action.width;
      return { ...views, columnWidths };
    }
    case 'orderGroups': {
      const names = [...new Set(action.names)];
      if (names.length > MAX_GROUPS || !names.every(validGroupName)) return views;
      return { ...views, groupOrder: names };
    }
    case 'orderMembers': {
      const ids = [...new Set(action.ids)];
      if (!SECTION_KEY.test(action.section) || ids.length > MAX_ORDERED
        || !ids.every((id) => typeof id === 'string' && id.length > 0 && id.length <= 4400)) return views;
      const memberOrder = { ...views.memberOrder, [action.section]: ids };
      if (Object.keys(memberOrder).length > MAX_GROUPS + 3) return views;
      return { ...views, memberOrder };
    }
    case 'setScroll':
      if (!has(action.pageId) || !Number.isSafeInteger(action.top) || action.top < 0) return views;
      return withView(action.pageId, { scrollTop: action.top });
    case 'setDateMode': {
      // One choice for every page, kept as the default for pages opened later.
      if (!has(action.pageId) || !DATE_MODES.includes(action.dateMode)) return views;
      const next: SavedViews = { ...views, dateMode: action.dateMode, views: { ...views.views } };
      for (const id of new Set([...views.order, ...Object.keys(views.views)])) {
        next.views[id] = { ...view(next, id), dateMode: action.dateMode };
      }
      return next;
    }
    case 'setWallLayout':
      if (!has(action.pageId) || !Number.isSafeInteger(action.columns) || action.columns < 0
        || action.columns > WALL_COLUMNS_MAX || !CARD_HEIGHTS.includes(action.height)) return views;
      return withView(action.pageId, { wallColumns: action.columns, cardHeight: action.height });
  }
}

/** Custom pages keep their saved mode and counts in sync with the live view (export). */
function syncPage(views: SavedViews, pageId: string): SavedViews {
  const page = views.pages.find((p) => p.id === pageId);
  const current = views.views[pageId];
  if (!page || !current) return views;
  const synced = { ...page, mode: current.mode, recentCount: current.recentCount, pointerRadius: current.pointerRadius };
  return { ...views, pages: views.pages.map((p) => (p.id === pageId ? synced : p)) };
}

/** Reopen: keep the last active page if it is still open, otherwise Overview. */
export function restoreViews(saved: SavedViews): SavedViews {
  const order = normalizeOrder(saved.order, saved.pinned, saved.pages);
  return { ...saved, order, activePage: order.includes(saved.activePage) ? saved.activePage : 'overview' };
}

export function presentPages(views: SavedViews, context: PageContext): PagesView {
  const tags = checkoutTags(context.snapshot);
  const tabs = views.order.map((id): TabView => {
    if (id === 'overview' || id === 'all-wall') {
      return { id, label: id === 'overview' ? 'Overview' : 'All Wall', kind: 'builtin', pinned: false,
        closable: false, available: true, pointerMode: id === 'all-wall', repoId: null, checkoutId: null };
    }
    const checkoutId = checkoutOf(id);
    if (checkoutId) {
      const found = findCheckout(context.snapshot, checkoutId);
      const path = found ? found.repo.relativePath : checkoutId.slice(0, checkoutId.lastIndexOf('#'));
      const label = found && found.checkout.kind !== 'main'
        ? `${path} · ${linkedName({ kind: found.checkout.kind, label: tags.get(found.checkout.id)?.tag ?? found.checkout.label })}`
        : path === '.' ? 'Root' : path;
      return { id, label, kind: 'detail', pinned: views.pinned.includes(id), closable: true,
        available: found !== null, pointerMode: found ? found.repo.pointer !== null : false,
        repoId: found?.repo.id ?? null, checkoutId };
    }
    const page = views.pages.find((p) => p.id === id);
    return { id, label: page?.name ?? id, kind: 'custom', pinned: page?.pinned ?? false, closable: false,
      available: page !== undefined, pointerMode: true, repoId: null, checkoutId: null };
  });
  const viewsOut: Record<string, PageView> = {};
  for (const id of views.order) viewsOut[id] = view(views, id);
  return { active: views.activePage, tabs, views: viewsOut, custom: views.pages,
    groups: orderGroups(context.groups ?? [], views.groupOrder),
    hiddenColumns: [...views.hiddenColumns], memberOrder: { ...views.memberOrder },
    columnWidths: { ...views.columnWidths }, columnOrder: [...views.columnOrder] };
}

/** The history a page view needs. Pointer mode sends the radius; recent mode the row
 * count. The root (no recorded pointer) always uses recent mode. */
export type VisibleHistory = { repoId: string; checkoutId: string; mode: 'recent' | 'pointer'; count: number; radius: number };

export function historyFor(repoId: string, checkoutId: string, pointerAvailable: boolean, page: PageView,
  minRows = 0): VisibleHistory {
  const mode = pointerAvailable ? page.mode : 'recent';
  return { repoId, checkoutId, mode, count: mode === 'recent' ? Math.max(page.recentCount, minRows) : RECENT_LIMITS.initial,
    radius: mode === 'pointer' ? page.pointerRadius : RADIUS_LIMITS.initial };
}

/** Histories visible on the active page only; hidden pages never query. Walls use
 * each repository's main checkout (worktrees only when explicitly selected). */
export function visibleHistoryKeys(views: SavedViews, context: PageContext): VisibleHistory[] {
  const active = views.activePage;
  const page = view(views, active);
  const checkoutId = checkoutOf(active);
  if (checkoutId) {
    const found = findCheckout(context.snapshot, checkoutId);
    return found ? [historyFor(found.repo.id, checkoutId, found.repo.pointer !== null, page, REPO_PAGE_ROWS)] : [];
  }
  if (active === 'all-wall') {
    return (context.snapshot?.repositories ?? []).flatMap((repo) => {
      const main = repo.checkouts.find((c) => c.kind === 'main');
      return main ? [historyFor(repo.id, main.id, repo.pointer !== null, page)] : [];
    });
  }
  const custom = views.pages.find((p) => p.id === active);
  if (!custom || !custom.sections.graph) return [];
  const minRows = custom.layout === 'repository' ? REPO_PAGE_ROWS : 0;
  return pageSources(context.snapshot, custom.sources, context.groups ?? [])
    .flatMap(({ found }) => (found ? [historyFor(found.repo.id, found.checkout.id, found.repo.pointer !== null, page, minRows)] : []));
}

/** A custom page's sources as checkouts: a selector names one, `@group` expands to the
 * group's members. Each checkout appears once, first occurrence wins; anything that
 * resolves to nothing is kept (with `found: null`) so the page can say so. */
export function pageSources(snapshot: Snapshot | null, sources: readonly Selector[], groups: readonly RepoGroup[]):
  { selector: Selector; label: string; found: ReturnType<typeof resolveSelector> }[] {
  const out: { selector: Selector; label: string; found: ReturnType<typeof resolveSelector> }[] = [];
  const seen = new Set<string>();
  const tags = checkoutTags(snapshot);
  for (const selector of sources) {
    const group = groupOf(selector);
    if (group !== null) {
      const { members } = resolveGroup(snapshot, groups, group);
      if (!members.length) out.push({ selector, label: `@${group}`, found: null });
      for (const member of members) {
        if (seen.has(member.checkout.id)) continue;
        seen.add(member.checkout.id);
        const linked = linkedName({ kind: member.checkout.kind, label: tags.get(member.checkout.id)?.tag ?? member.checkout.label });
        const label = linked ? `${member.repo.relativePath} · ${linked}` : member.repo.relativePath;
        out.push({ selector: { repo: member.repo.relativePath, worktree: selectorName(member.checkout) }, label, found: member });
      }
      continue;
    }
    const found = resolveSelector(snapshot, selector);
    if (found && seen.has(found.checkout.id)) continue;
    if (found) seen.add(found.checkout.id);
    out.push({ selector, label: selectorLabel(selector.repo, selector.worktree), found });
  }
  return out;
}
