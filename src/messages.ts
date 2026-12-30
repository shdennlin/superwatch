/** The browser → host message boundary.
 *
 * The webview may only send these actions, with exact key sets, bounded values and
 * IDs that exist in the current snapshot/page registry. It can never supply a path,
 * URL, command ID, page text or serialized native request: the host is the only
 * component that builds native requests, and page names/sources are edited natively. Export/import/reset are host commands the page may only ask
 * to invoke, without arguments. */
import type { HistoryMode } from './backend/contracts';
import { HIDEABLE_COLUMNS, SIZABLE_COLUMNS, validColumnWidth } from './pages/model';
import { isColumnOrder } from './pages/columns';

export const MAX_MESSAGE_CHARS = 64 * 1024;
export const MAX_ID = 512;
export const MAX_COUNT = 2000;
export const MAX_PAGES = 256;
export const MAX_PATH = 16_384;
const COMMANDS = ['exportPages', 'importPages', 'resetViews', 'goToPage', 'previousPage', 'nextPage', 'openSourceControl'] as const;
/** The commit context-menu commands a keyboard shortcut may run (superwatch.commit.<name>). */
const COMMIT_COMMANDS = ['copyHash', 'copySubject', 'selectForCompare', 'compareWithSelected', 'diffWithWorkingTree', 'pin'] as const;

export type BrowserAction =
  | { type: 'ready' }
  | { type: 'requestGitHubSignIn' }
  | { type: 'openGitHubSetting' }
  | { type: 'requestEditGroups' }
  | { type: 'requestColumns' }
  | { type: 'orderGroups'; names: string[] }
  | { type: 'orderMembers'; section: string; ids: string[] }
  | { type: 'setGroupBy'; pageId: string; groupBy: 'tree' | 'groups' | 'attention' | 'feature' | 'workspace' }
  | { type: 'setDateMode'; pageId: string; dateMode: 'author' | 'commit' | 'age' }
  | { type: 'setColumnWidth'; column: string; width: number | null }
  | { type: 'setColumnOrder'; columns: string[] }
  | { type: 'selectPage'; pageId: string }
  | { type: 'openRepository'; repoId: string; checkoutId: string | null }
  | { type: 'closePage'; pageId: string }
  | { type: 'pinPage'; pageId: string; pinned: boolean }
  | { type: 'reorderPage'; pageId: string; index: number }
  | { type: 'setGraphMode'; pageId: string; repoId: string; checkoutId: string; mode: HistoryMode }
  | { type: 'setCount'; pageId: string; repoId: string; checkoutId: string; count: number }
  | { type: 'setWallLayout'; pageId: string; columns: number; height: 'small' | 'medium' | 'large' }
  | { type: 'requestNewPage' }
  | { type: 'requestEditPage'; pageId: string }
  | { type: 'renamePage'; pageId: string }
  | { type: 'deleteCustomPage'; pageId: string }
  | { type: 'requestRefresh' }
  | { type: 'requestCompare'; repoId: string; checkoutId: string; pick: boolean }
  /** Cmd/Ctrl+click on a commit row: compare it with the commit selected for compare (or select it). */
  | { type: 'compareClick'; repoId: string; checkoutId: string; oid: string }
  | { type: 'requestLoadMore'; pageId: string; repoId: string; checkoutId: string; mode: HistoryMode; generation: number }
  | { type: 'requestCommitDetails'; repoId: string; checkoutId: string; oid: string; generation: number }
  | { type: 'openFileDiff'; repoId: string; checkoutId: string; oid: string; path: string }
  | { type: 'openPullRequest'; repoId: string; checkoutId: string; number: number }
  /** Open a GitHub Actions run of the checkout's branch; the host finds its link in the runs it read. */
  | { type: 'openRun'; repoId: string; checkoutId: string; runId: number }
  | { type: 'openRuns'; repoId: string; checkoutId: string }
  | { type: 'openRepositoryOnHost'; repoId: string; checkoutId: string }
  | { type: 'openAllChanges'; repoId: string; checkoutId: string; oid: string }
  | { type: 'requestWorkingChanges'; repoId: string; checkoutId: string; generation: number }
  | { type: 'openWorkingDiff'; repoId: string; checkoutId: string; path: string }
  | { type: 'openWorkingChanges'; repoId: string; checkoutId: string }
  | { type: 'runCommitCommand'; command: (typeof COMMIT_COMMANDS)[number]; repoId: string; checkoutId: string; oid: string }
  | { type: 'saveScroll'; pageId: string; top: number; left: number }
  | { type: 'requestCommand'; command: (typeof COMMANDS)[number] }
  /** The page's JS heap in bytes, answering requestMemory (trace only). */
  | { type: 'memoryReport'; used: number; total: number };

/** What the host currently knows; message IDs must refer to these. */
export interface MessageContext {
  generation: number;
  pages: ReadonlySet<string>;
  /** The subset of `pages` that are saved custom pages (editable/deletable). */
  customPages: ReadonlySet<string>;
  /** repoId → its checkout IDs, from the current snapshot. */
  checkouts: ReadonlyMap<string, ReadonlySet<string>>;
}

export type Validation =
  | { kind: 'action'; action: BrowserAction }
  | { kind: 'stale' }
  | { kind: 'rejected'; reason: string };

class Reject extends Error {}

const KEYS: Record<BrowserAction['type'], readonly string[]> = {
  ready: [],
  requestGitHubSignIn: [],
  openGitHubSetting: [],
  requestEditGroups: [],
  requestColumns: [],
  orderGroups: ['names'],
  orderMembers: ['section', 'ids'],
  setGroupBy: ['pageId', 'groupBy'],
  setDateMode: ['pageId', 'dateMode'],
  setColumnWidth: ['column', 'width'],
  setColumnOrder: ['columns'],
  selectPage: ['pageId'],
  openRepository: ['repoId', 'checkoutId'],
  closePage: ['pageId'],
  pinPage: ['pageId', 'pinned'],
  reorderPage: ['pageId', 'index'],
  setGraphMode: ['pageId', 'repoId', 'checkoutId', 'mode'],
  setCount: ['pageId', 'repoId', 'checkoutId', 'count'],
  setWallLayout: ['pageId', 'columns', 'height'],
  requestNewPage: [],
  requestEditPage: ['pageId'],
  renamePage: ['pageId'],
  deleteCustomPage: ['pageId'],
  requestRefresh: [],
  requestCompare: ['repoId', 'checkoutId', 'pick'],
  compareClick: ['repoId', 'checkoutId', 'oid'],
  requestLoadMore: ['pageId', 'repoId', 'checkoutId', 'mode', 'generation'],
  requestCommitDetails: ['repoId', 'checkoutId', 'oid', 'generation'],
  openFileDiff: ['repoId', 'checkoutId', 'oid', 'path'],
  openPullRequest: ['repoId', 'checkoutId', 'number'],
  openRun: ['repoId', 'checkoutId', 'runId'],
  openRuns: ['repoId', 'checkoutId'],
  openRepositoryOnHost: ['repoId', 'checkoutId'],
  openAllChanges: ['repoId', 'checkoutId', 'oid'],
  requestWorkingChanges: ['repoId', 'checkoutId', 'generation'],
  openWorkingDiff: ['repoId', 'checkoutId', 'path'],
  openWorkingChanges: ['repoId', 'checkoutId'],
  runCommitCommand: ['command', 'repoId', 'checkoutId', 'oid'],
  saveScroll: ['pageId', 'top', 'left'],
  requestCommand: ['command'],
  memoryReport: ['used', 'total'],
};

/** A bounded array of nonempty bounded strings. */
function strings(value: unknown, field: string, max: number, maxLength: number): string[] {
  if (!Array.isArray(value) || value.length > max) reject(`${field} must be an array of at most ${max} items`);
  const list = value as unknown[];
  if (!list.every((v) => typeof v === 'string' && v.length > 0 && v.length <= maxLength)) reject(`${field} must hold nonempty strings`);
  return list as string[];
}

function reject(reason: string): never {
  throw new Reject(reason);
}

function plainObject(value: unknown, what: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) reject(`${what} must be an object`);
  return value as Record<string, unknown>;
}

function exactKeys(obj: Record<string, unknown>, keys: readonly string[], what: string): void {
  for (const key of Object.keys(obj)) if (!keys.includes(key)) reject(`${what}: unknown field ${key}`);
  for (const key of keys) if (!Object.prototype.hasOwnProperty.call(obj, key)) reject(`${what}: missing ${key}`);
}

function id(value: unknown, name: string): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_ID) reject(`${name} must be a known ID`);
  return value;
}

function integer(value: unknown, name: string, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
    reject(`${name} must be an integer in ${min}..${max}`);
  }
  return value;
}

export function validateAction(raw: unknown, context: MessageContext): Validation {
  try {
    let size: number;
    try {
      size = JSON.stringify(raw)?.length ?? 0;
    } catch {
      reject('message is not serializable');
    }
    if (size > MAX_MESSAGE_CHARS) reject('message is too large');
    const obj = plainObject(raw, 'message');
    const type = obj.type;
    if (typeof type !== 'string' || !Object.prototype.hasOwnProperty.call(KEYS, type)) reject('unknown message type');
    exactKeys(obj, ['type', ...KEYS[type as BrowserAction['type']]], type);

    const page = () => {
      const pageId = id(obj.pageId, 'pageId');
      if (!context.pages.has(pageId)) reject('pageId is not an open page');
      return pageId;
    };
    const repo = (value: unknown = obj.repoId) => {
      const repoId = id(value, 'repoId');
      if (!context.checkouts.has(repoId)) reject('repoId is not in the current snapshot');
      return repoId;
    };
    const checkout = (repoId: string, value: unknown = obj.checkoutId) => {
      const checkoutId = id(value, 'checkoutId');
      if (!context.checkouts.get(repoId)?.has(checkoutId)) reject('checkoutId does not belong to repoId');
      return checkoutId;
    };
    const mode = (): HistoryMode => {
      if (obj.mode !== 'recent' && obj.mode !== 'pointer') reject('mode must be recent or pointer');
      return obj.mode;
    };

    let action: BrowserAction;
    switch (type as BrowserAction['type']) {
      case 'ready': action = { type: 'ready' }; break;
      case 'requestGitHubSignIn': action = { type: 'requestGitHubSignIn' }; break;
      case 'openGitHubSetting': action = { type: 'openGitHubSetting' }; break;
      case 'requestEditGroups': action = { type: 'requestEditGroups' }; break;
      case 'requestColumns': action = { type: 'requestColumns' }; break;
      case 'orderGroups': {
        const names = strings(obj.names, 'names', 100, 64);
        if (!names.every((n) => /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(n))) reject('names must be group names');
        action = { type: 'orderGroups', names };
        break;
      }
      case 'orderMembers': {
        if (typeof obj.section !== 'string' || !/^(group:[A-Za-z0-9][A-Za-z0-9._-]{0,63}|other|attention|rest)$/.test(obj.section)) {
          reject('section must be a group, other, attention or rest');
        }
        action = { type: 'orderMembers', section: obj.section as string, ids: strings(obj.ids, 'ids', 1000, MAX_ID) };
        break;
      }
      case 'setColumnWidth': {
        if (!(SIZABLE_COLUMNS as readonly unknown[]).includes(obj.column)) reject('column must be an Overview column');
        if (obj.width !== null && !validColumnWidth(obj.width)) reject('width must be null or a whole number of pixels from 40 to 800');
        action = { type: 'setColumnWidth', column: obj.column as string, width: obj.width as number | null };
        break;
      }
      case 'setColumnOrder': {
        if (!isColumnOrder(obj.columns, HIDEABLE_COLUMNS)) reject('columns must list every Overview column once');
        action = { type: 'setColumnOrder', columns: obj.columns as string[] };
        break;
      }
      case 'setDateMode': {
        const pageId = page();
        if (obj.dateMode !== 'author' && obj.dateMode !== 'commit' && obj.dateMode !== 'age') reject('dateMode must be author, commit or age');
        action = { type: 'setDateMode', pageId, dateMode: obj.dateMode as 'author' | 'commit' | 'age' };
        break;
      }
      case 'setGroupBy': {
        const pageId = page();
        if (obj.groupBy !== 'tree' && obj.groupBy !== 'groups' && obj.groupBy !== 'attention' && obj.groupBy !== 'feature' && obj.groupBy !== 'workspace') {
          reject('groupBy must be tree, groups, attention or feature');
        }
        action = { type: 'setGroupBy', pageId, groupBy: obj.groupBy as 'tree' | 'groups' | 'attention' | 'feature' | 'workspace' };
        break;
      }
      case 'requestRefresh': action = { type: 'requestRefresh' }; break;
      case 'compareClick': {
        const repoId = repo();
        const checkoutId = checkout(repoId);
        if (typeof obj.oid !== 'string' || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(obj.oid)) reject('oid must be a full lowercase object ID');
        action = { type: 'compareClick', repoId, checkoutId, oid: obj.oid };
        break;
      }
      case 'requestCompare': {
        const repoId = repo();
        if (typeof obj.pick !== 'boolean') reject('pick must be a boolean');
        action = { type: 'requestCompare', repoId, checkoutId: checkout(repoId), pick: obj.pick };
        break;
      }
      case 'selectPage': action = { type: 'selectPage', pageId: page() }; break;
      case 'closePage': action = { type: 'closePage', pageId: page() }; break;
      case 'pinPage':
        if (typeof obj.pinned !== 'boolean') reject('pinned must be a boolean');
        action = { type: 'pinPage', pageId: page(), pinned: obj.pinned };
        break;
      case 'reorderPage':
        action = { type: 'reorderPage', pageId: page(), index: integer(obj.index, 'index', 0, context.pages.size - 1) };
        break;
      case 'openRepository': {
        const repoId = repo();
        action = { type: 'openRepository', repoId, checkoutId: obj.checkoutId === null ? null : checkout(repoId) };
        break;
      }
      case 'setGraphMode': {
        const pageId = page();
        const repoId = repo();
        action = { type: 'setGraphMode', pageId, repoId, checkoutId: checkout(repoId), mode: mode() };
        break;
      }
      case 'setCount': {
        const pageId = page();
        const repoId = repo();
        action = { type: 'setCount', pageId, repoId, checkoutId: checkout(repoId), count: integer(obj.count, 'count', 0, MAX_COUNT) };
        break;
      }
      case 'requestLoadMore': {
        const pageId = page();
        const repoId = repo();
        const checkoutId = checkout(repoId);
        const m = mode();
        // Not checked against the current snapshot: the page's history may be from an older generation
        // that the snapshot did not change, and the coordinator reads it again under the right one.
        const generation = integer(obj.generation, 'generation', 0, Number.MAX_SAFE_INTEGER);
        action = { type: 'requestLoadMore', pageId, repoId, checkoutId, mode: m, generation };
        break;
      }
      case 'requestCommitDetails': {
        const repoId = repo();
        const checkoutId = checkout(repoId);
        if (typeof obj.oid !== 'string' || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(obj.oid)) {
          reject('oid must be a full lowercase object ID');
        }
        const generation = integer(obj.generation, 'generation', 0, Number.MAX_SAFE_INTEGER);
        if (generation !== context.generation) return { kind: 'stale' };
        action = { type: 'requestCommitDetails', repoId, checkoutId, oid: obj.oid, generation };
        break;
      }
      case 'openFileDiff': {
        const repoId = repo();
        const checkoutId = checkout(repoId);
        if (typeof obj.oid !== 'string' || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(obj.oid)) {
          reject('oid must be a full lowercase object ID');
        }
        // Only a path the host listed for this commit is opened (checked again by the host).
        if (typeof obj.path !== 'string' || obj.path.length === 0 || obj.path.length > MAX_PATH || obj.path.includes('\0')) {
          reject('path must be a changed file of the commit');
        }
        action = { type: 'openFileDiff', repoId, checkoutId, oid: obj.oid, path: obj.path };
        break;
      }
      case 'openAllChanges': {
        const repoId = repo();
        const checkoutId = checkout(repoId);
        if (typeof obj.oid !== 'string' || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(obj.oid)) reject('oid must be a full lowercase object ID');
        action = { type: 'openAllChanges', repoId, checkoutId, oid: obj.oid as string };
        break;
      }
      case 'requestWorkingChanges': {
        const repoId = repo();
        const checkoutId = checkout(repoId);
        const generation = integer(obj.generation, 'generation', 0, Number.MAX_SAFE_INTEGER);
        if (generation !== context.generation) return { kind: 'stale' };
        action = { type: 'requestWorkingChanges', repoId, checkoutId, generation };
        break;
      }
      case 'openWorkingDiff': {
        const repoId = repo();
        const checkoutId = checkout(repoId);
        // Only a path the host listed for this checkout is opened (checked again by the host).
        if (typeof obj.path !== 'string' || obj.path.length === 0 || obj.path.length > MAX_PATH || obj.path.includes('\0')) {
          reject('path must be a changed file of the checkout');
        }
        action = { type: 'openWorkingDiff', repoId, checkoutId, path: obj.path };
        break;
      }
      case 'openWorkingChanges': {
        const repoId = repo();
        action = { type: 'openWorkingChanges', repoId, checkoutId: checkout(repoId) };
        break;
      }
      case 'runCommitCommand': {
        const repoId = repo();
        const checkoutId = checkout(repoId);
        if (!(COMMIT_COMMANDS as readonly unknown[]).includes(obj.command)) reject('command is not a commit command');
        if (typeof obj.oid !== 'string' || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(obj.oid)) reject('oid must be a full lowercase object ID');
        action = { type: 'runCommitCommand', command: obj.command as (typeof COMMIT_COMMANDS)[number], repoId, checkoutId, oid: obj.oid };
        break;
      }
      case 'openPullRequest': {
        const repoId = repo();
        const checkoutId = checkout(repoId);
        // Only the number comes from the page; the host and repository come from the snapshot.
        action = { type: 'openPullRequest', repoId, checkoutId, number: integer(obj.number, 'number', 1, 999_999_999_999_999) };
        break;
      }
      case 'openRun': {
        const repoId = repo();
        const checkoutId = checkout(repoId);
        // Only the run's number comes from the page; the link is the one GitHub sent the host.
        action = { type: 'openRun', repoId, checkoutId, runId: integer(obj.runId, 'runId', 1, 999_999_999_999_999) };
        break;
      }
      case 'openRuns': {
        // The page names only the checkout; the page of its runs is built by the host.
        const repoId = repo();
        action = { type: 'openRuns', repoId, checkoutId: checkout(repoId) };
        break;
      }
      case 'openRepositoryOnHost': {
        // The page names only the checkout; the link comes from the snapshot.
        const repoId = repo();
        action = { type: 'openRepositoryOnHost', repoId, checkoutId: checkout(repoId) };
        break;
      }
      case 'setWallLayout': {
        const pageId = page();
        if (obj.height !== 'small' && obj.height !== 'medium' && obj.height !== 'large') reject('height must be small, medium or large');
        action = { type: 'setWallLayout', pageId, columns: integer(obj.columns, 'columns', 0, 6), height: obj.height as 'small' | 'medium' | 'large' };
        break;
      }
      case 'saveScroll':
        action = {
          type: 'saveScroll', pageId: page(),
          top: integer(obj.top, 'top', 0, 10_000_000), left: integer(obj.left, 'left', 0, 10_000_000),
        };
        break;
      case 'requestNewPage': action = { type: 'requestNewPage' }; break;
      case 'requestEditPage': case 'renamePage': case 'deleteCustomPage': {
        const pageId = page();
        if (!context.customPages.has(pageId)) reject('pageId is not a custom page');
        action = { type, pageId } as BrowserAction;
        break;
      }
      case 'memoryReport': {
        // Bytes, at most 1 TiB; only ever logged as whole megabytes.
        const used = integer(obj.used, 'used', 0, 2 ** 40);
        const total = integer(obj.total, 'total', 0, 2 ** 40);
        action = { type: 'memoryReport', used, total };
        break;
      }
      case 'requestCommand':
        if (!(COMMANDS as readonly unknown[]).includes(obj.command)) reject('command is not a page command');
        action = { type: 'requestCommand', command: obj.command as (typeof COMMANDS)[number] };
        break;
    }
    return { kind: 'action', action };
  } catch (error) {
    if (error instanceof Reject) return { kind: 'rejected', reason: error.message };
    throw error;
  }
}
