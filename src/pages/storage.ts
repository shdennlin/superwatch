/** Durable per-root view state in extension-managed workspace state. Never writes
 * into a monitored repository. A stored payload that cannot be decoded is kept
 * untouched (writes pause) until the user explicitly resets this root's views. */
import { isColumnOrder } from './columns';
import { HIDEABLE_COLUMNS, initialViews, MAX_PAGES, restoreViews, SIZABLE_COLUMNS, validColumnWidth, type PageView, type SavedViews } from './model';
import { builtinsFirst, count, dateMode, list, pageView, PageDataError, record, savedGroup, savedPage } from './validate';
import { MAX_GROUPS, MAX_ORDERED, SECTION_KEY, validGroupName } from './groups';

export interface StateStore {
  get<T>(key: string): T | undefined;
  update(key: string, value: unknown): PromiseLike<void>;
}

export function viewsKey(rootUri: string): string {
  return `superwatch.views.v1:${encodeURIComponent(rootUri)}`;
}

export const SCROLL_DEBOUNCE_MS = 500;

export function decodeViews(raw: unknown): { views: SavedViews; error?: string } {
  try {
    if (typeof raw === 'object' && raw !== null && 'version' in raw && (raw as { version: unknown }).version !== 1) {
      return { views: initialViews(), error: `Saved views use version ${String((raw as { version: unknown }).version)}; a migration is required.` };
    }
    // Groups came later (2026-11-18): views saved before them have none.
    // Later fields (groups, hiddenColumns; 2026-11-18) are optional on read. `attention` is
    // still allowed, and ignored: views saved while there was a Needs attention grouping have it.
    const has = (key: string) => typeof raw === 'object' && raw !== null && Object.prototype.hasOwnProperty.call(raw, key);
    const hasGroups = has('groups');
    const later = ['groups', 'attention', 'hiddenColumns', 'groupOrder', 'memberOrder', 'columnWidths', 'columnOrder', 'dateMode'].filter(has);
    const obj = record(raw, 'views', ['version', 'pages', 'activePage', 'order', 'views', 'pinned', ...later]);
    // The date mode for all pages (2026-11-22); views saved before it read as author dates.
    const dateModeDefault = has('dateMode') ? dateMode(obj.dateMode, 'views.dateMode') : 'author';
    count(obj.version, 'views.version', 1, 1);
    const pages = list(obj.pages, 'views.pages', MAX_PAGES, savedPage);
    const order = list(obj.order, 'views.order', 1024, (v, p) => {
      if (typeof v !== 'string' || !v) throw new PageDataError(p, 'must be a page ID');
      return v;
    });
    builtinsFirst(order, 'views.order');
    for (const page of pages) if (!order.includes(page.id)) throw new PageDataError('views.order', `is missing ${page.id}`);
    if (typeof obj.views !== 'object' || obj.views === null || Array.isArray(obj.views)) {
      throw new PageDataError('views.views', 'must be an object');
    }
    const views: Record<string, PageView> = {};
    for (const [id, value] of Object.entries(obj.views as Record<string, unknown>)) {
      if (!order.includes(id)) throw new PageDataError(`views.views.${id}`, 'is not an open page');
      views[id] = pageView(value, `views.views.${id}`);
    }
    const pinned = list(obj.pinned, 'views.pinned', 1024, (v, p) => {
      if (typeof v !== 'string' || !order.includes(v)) throw new PageDataError(p, 'must be an open page');
      return v;
    });
    const activePage = typeof obj.activePage === 'string' ? obj.activePage : 'overview';
    const groups = hasGroups ? list(obj.groups, 'views.groups', MAX_GROUPS, savedGroup) : [];
    if (new Set(groups.map((g) => g.name)).size !== groups.length) throw new PageDataError('views.groups', 'has a duplicate name');
    const hiddenColumns = has('hiddenColumns') ? list(obj.hiddenColumns, 'views.hiddenColumns', HIDEABLE_COLUMNS.length, (v, p) => {
      if (!(HIDEABLE_COLUMNS as readonly unknown[]).includes(v)) throw new PageDataError(p, 'must be a column name');
      return v as string;
    }) : [];
    // The Overview's column order (2026-11-25): every hideable column once; default is the built-in order.
    const columnOrder = has('columnOrder') ? list(obj.columnOrder, 'views.columnOrder', HIDEABLE_COLUMNS.length, (v, p) => {
      if (!(HIDEABLE_COLUMNS as readonly unknown[]).includes(v)) throw new PageDataError(p, 'must be a column name');
      return v as string;
    }) : [...HIDEABLE_COLUMNS];
    // CI (2026-12-15) joined the columns: an order saved before it gets CI just before Open PR.
    if (!columnOrder.includes('ci') && columnOrder.length === HIDEABLE_COLUMNS.length - 1) {
      columnOrder.splice(Math.max(columnOrder.indexOf('openPr'), 0), 0, 'ci');
    }
    if (!isColumnOrder(columnOrder, HIDEABLE_COLUMNS)) throw new PageDataError('views.columnOrder', 'must list every Overview column once');
    const groupOrder = has('groupOrder') ? list(obj.groupOrder, 'views.groupOrder', MAX_GROUPS, (v, p) => {
      if (typeof v !== 'string' || !validGroupName(v)) throw new PageDataError(p, 'must be a group name');
      return v;
    }) : [];
    const memberOrder: Record<string, string[]> = {};
    if (has('memberOrder')) {
      if (typeof obj.memberOrder !== 'object' || obj.memberOrder === null || Array.isArray(obj.memberOrder)) {
        throw new PageDataError('views.memberOrder', 'must be an object');
      }
      const entries = Object.entries(obj.memberOrder as Record<string, unknown>);
      if (entries.length > MAX_GROUPS + 3) throw new PageDataError('views.memberOrder', 'has too many sections');
      for (const [key, value] of entries) {
        if (!SECTION_KEY.test(key)) throw new PageDataError(`views.memberOrder.${key.slice(0, 80)}`, 'is not a section');
        memberOrder[key] = list(value, `views.memberOrder.${key}`, MAX_ORDERED, (v, p) => {
          if (typeof v !== 'string' || !v || v.length > 4400) throw new PageDataError(p, 'must be a checkout ID');
          return v;
        });
      }
    }
    const columnWidths: Record<string, number> = {};
    if (has('columnWidths')) {
      if (typeof obj.columnWidths !== 'object' || obj.columnWidths === null || Array.isArray(obj.columnWidths)) {
        throw new PageDataError('views.columnWidths', 'must be an object');
      }
      for (const [column, width] of Object.entries(obj.columnWidths as Record<string, unknown>)) {
        if (!(SIZABLE_COLUMNS as readonly string[]).includes(column)) throw new PageDataError(`views.columnWidths.${column.slice(0, 80)}`, 'is not a column');
        if (!validColumnWidth(width)) throw new PageDataError(`views.columnWidths.${column}`, 'must be a width from 40 to 800');
        columnWidths[column] = width;
      }
    }
    return { views: restoreViews({ version: 1, pages, activePage, order, views, pinned, groups, hiddenColumns, groupOrder, memberOrder, columnWidths,
      columnOrder, dateMode: dateModeDefault }) };
  } catch (error) {
    return { views: initialViews(), error: `Saved views could not be read (${(error as Error).message}).` };
  }
}

/** The stored value as this storage compares it (undefined when nothing is stored). */
function serialized(value: unknown): string | undefined {
  return value === undefined ? undefined : JSON.stringify(value);
}

/** Groups in a stored payload that does not decode, when it still has a list of them. */
function rawGroupCount(raw: unknown): string {
  const groups = typeof raw === 'object' && raw !== null ? (raw as { groups?: unknown }).groups : undefined;
  return Array.isArray(groups) ? String(groups.length) : 'unknown';
}

export class ViewStorage {
  private timer: unknown;
  private latest: SavedViews | null = null;
  /** Set when the stored payload is unreadable: it is preserved until reset. */
  private blocked = false;
  /** The stored payload as this storage last read or wrote it (undefined: nothing stored). */
  private known: string | undefined;

  constructor(
    private readonly store: StateStore,
    private readonly rootUri: string,
    private readonly schedule: (callback: () => void, delay: number) => unknown = (callback, delay) => setTimeout(callback, delay),
    private readonly cancel: (handle: unknown) => void = (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
    private readonly log: (event: string, detail?: string) => void = () => undefined,
  ) {}

  /** A write goes ahead only over the payload this storage read or wrote, and only while
   * that payload can be read. Anything else was written by someone else: it is kept. */
  private mayWrite(): boolean {
    if (this.blocked) return false;
    if (serialized(this.store.get<unknown>(this.key)) === this.known) return true;
    this.log('views write refused', 'the stored views changed since this window read them');
    return false;
  }

  private get key(): string {
    return viewsKey(this.rootUri);
  }

  /** `fresh`: nothing was ever saved for this root (its first time open). */
  load(): { views: SavedViews; error?: string; fresh?: boolean } {
    const raw = this.store.get<unknown>(this.key);
    this.known = serialized(raw);
    if (raw === undefined) {
      this.log('views', 'load found=no groups=0 error=none');
      return { views: initialViews(), fresh: true };
    }
    const result = decodeViews(raw);
    this.blocked = result.error !== undefined;
    const groups = result.error === undefined ? String(result.views.groups.length) : rawGroupCount(raw);
    this.log('views', `load found=yes groups=${groups} error=${result.error ?? 'none'}`);
    return result;
  }

  /** Immediate write (custom page edits); supersedes a pending debounced write.
   * Refuses (returns false) to store a state that would not decode on the next load. */
  async saveNow(views: SavedViews): Promise<boolean> {
    this.clearTimer();
    this.latest = null;
    if (!this.mayWrite() || decodeViews(structuredClone(views)).error) return false;
    await this.store.update(this.key, views);
    this.known = serialized(views);
    return true;
  }

  /** Debounced write (scroll, focus, page switches). */
  saveLater(views: SavedViews): void {
    this.latest = views;
    this.clearTimer();
    this.timer = this.schedule(() => {
      this.timer = undefined;
      void this.flush();
    }, SCROLL_DEBOUNCE_MS);
  }

  /** Write the latest pending state now (panel disposal). */
  async flush(): Promise<void> {
    this.clearTimer();
    const pending = this.latest;
    this.latest = null;
    if (pending && this.mayWrite() && !decodeViews(structuredClone(pending)).error) {
      await this.store.update(this.key, pending);
      this.known = serialized(pending);
    }
  }

  /** Clear only this root's stored views; writes resume afterwards. */
  async reset(): Promise<void> {
    this.clearTimer();
    this.latest = null;
    this.blocked = false;
    await this.store.update(this.key, undefined);
    this.known = undefined;
  }

  private clearTimer(): void {
    if (this.timer !== undefined) this.cancel(this.timer);
    this.timer = undefined;
  }
}
