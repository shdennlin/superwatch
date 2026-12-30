/** Browser state: applies versioned host messages. Only lightweight view state is
 * stored through the VS Code API; the host's workspace state is the durable source. */
import type { Snapshot } from '../src/backend/contracts';
import type { PagesView } from '../src/pages/model';
import type { DetailsMessageEntry, HistoryMessageEntry, HostMessage, Summary, WorkingMessageEntry } from '../src/protocol';
import { OFF, type GitHubView } from '../src/github';

export interface BrowserState {
  trusted: boolean | null;
  summary: Summary | null;
  snapshot: Snapshot | null;
  histories: ReadonlyMap<string, HistoryMessageEntry>;
  /** Details of the most recently selected commit. */
  details: DetailsMessageEntry | null;
  /** Uncommitted changes of the checkout whose row was last selected. */
  working: WorkingMessageEntry | null;
  pages: PagesView | null;
  view: unknown;
  /** Repositories whose worktree rows are collapsed in the Overview. */
  collapsed: ReadonlySet<string>;
  /** Open pull requests from GitHub; `off` unless the user turned the setting on. */
  github: GitHubView;
}

export const initialBrowserState: BrowserState = {
  trusted: null, summary: null, snapshot: null, histories: new Map(), details: null, working: null, pages: null, view: null,
  collapsed: new Set(), github: OFF,
};

const TYPES = new Set(['initialState', 'snapshot', 'history', 'histories', 'commitDetails', 'queryError', 'pagesChanged', 'viewState', 'trust',
  'navigate', 'pullRequests', 'workingChanges', 'pinCommit', 'compareBase', 'appearance', 'requestMemory']);

export function isHostMessage(data: unknown): data is HostMessage {
  return typeof data === 'object' && data !== null
    && (data as { version?: unknown }).version === 1
    && TYPES.has((data as { type?: unknown }).type as string);
}

export function historyId(entry: Pick<HistoryMessageEntry, 'repoId' | 'checkoutId' | 'mode' | 'count' | 'radius'>): string {
  return [entry.repoId, entry.checkoutId, entry.mode, entry.count, entry.radius].join('\u0000');
}

export function reduce(state: BrowserState, message: HostMessage): BrowserState {
  switch (message.type) {
    case 'initialState':
      return { ...state, trusted: message.trusted, summary: message.summary, snapshot: message.snapshot,
        pages: message.pages, view: message.view };
    case 'snapshot':
      return { ...state, summary: message.summary, snapshot: message.snapshot ?? state.snapshot };
    case 'history': {
      const histories = new Map(state.histories);
      histories.set(historyId(message.entry), message.entry);
      return { ...state, histories };
    }
    case 'histories': {
      // One copy of the map for the whole batch: one render afterwards, not one per entry.
      const histories = new Map(state.histories);
      for (const entry of message.entries) histories.set(historyId(entry), entry);
      return { ...state, histories };
    }
    case 'commitDetails':
      return { ...state, details: message.entry };
    case 'workingChanges':
      return { ...state, working: message.entry };
    case 'requestMemory':
      return state;
    case 'appearance':
      // Applied to the document by the page itself (see main.ts).
      return state;
    case 'compareBase':
      // Kept by the page itself (see main.ts).
      return state;
    case 'pinCommit':
      // Kept by the page itself (see main.ts); nothing in the shared state changes.
      return state;
    case 'queryError':
      return state.summary
        ? { ...state, summary: { ...state.summary, lastError: { message: message.message, at: message.at } } }
        : state;
    case 'pagesChanged':
      return { ...state, pages: message.pages };
    case 'viewState':
      return { ...state, view: message.view };
    case 'trust':
      return { ...state, trusted: message.trusted };
    case 'navigate':
      return state;
    case 'pullRequests':
      return { ...state, github: message.view };
  }
}

export function toggleCollapsed(state: BrowserState, repoId: string): BrowserState {
  const collapsed = new Set(state.collapsed);
  if (collapsed.has(repoId)) collapsed.delete(repoId); else collapsed.add(repoId);
  return { ...state, collapsed };
}

/** Collapse or expand the worktree rows of every listed repository at once. */
export function setCollapsedAll(state: BrowserState, repoIds: readonly string[], collapse: boolean): BrowserState {
  const collapsed = new Set(state.collapsed);
  for (const id of repoIds) {
    if (collapse) collapsed.add(id); else collapsed.delete(id);
  }
  return { ...state, collapsed };
}
