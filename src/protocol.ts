/** Host → browser messages (version 1). Data comes from validated native responses;
 * the browser renders it as text only. Shared by host and browser builds. */
import type { CommitDetails, HistoryMode, History, Snapshot, WorkingChanges } from './backend/contracts';
import type { PagesView } from './pages/model';
import type { BranchGroups } from './branches';
import type { TicketSetting } from './features';
import type { GitHubView } from './github';

export type Summary = {
  root: string | null;
  revision: string;
  lastSuccess: string | null;
  lastError: { message: string; at: string } | null;
  focused: boolean;
  /** Branch colour groups from the user's settings. */
  branches: BranchGroups;
  /** Ticket numbers that make checkouts one feature (`superwatch.ticketPattern`). */
  tickets: TicketSetting;
};

export type HistoryMessageEntry = {
  repoId: string;
  checkoutId: string;
  mode: HistoryMode;
  count: number;
  radius: number;
  generation: number;
  state: 'pending' | 'ready' | 'error';
  history: History | null;
  error: { code: string; message: string } | null;
};

/** Details of one selected commit (author, message, changed files). */
export type WorkingMessageEntry = {
  repoId: string;
  checkoutId: string;
  generation: number;
  state: 'pending' | 'ready' | 'error';
  changes: WorkingChanges | null;
  error: { code: string; message: string } | null;
};

export type DetailsMessageEntry = {
  repoId: string;
  checkoutId: string;
  oid: string;
  generation: number;
  state: 'pending' | 'ready' | 'error';
  details: CommitDetails | null;
  error: { code: string; message: string } | null;
};

export type HostMessage = { version: 1 } & (
  | { type: 'initialState'; trusted: boolean; summary: Summary; snapshot: Snapshot | null; pages: PagesView | null; view: unknown }
  | { type: 'snapshot'; summary: Summary; snapshot: Snapshot | null }
  | { type: 'history'; entry: HistoryMessageEntry }
  /** Several histories that arrived within one frame (a reload brings one per repository). */
  | { type: 'histories'; entries: HistoryMessageEntry[] }
  | { type: 'commitDetails'; entry: DetailsMessageEntry }
  /** While the trace is on: report the page's JS heap (answered with memoryReport). */
  | { type: 'requestMemory' }
  /** Text size from `superwatch.fontSize` (null: follow VS Code). */
  | { type: 'appearance'; fontSize: number | null }
  /** One checkout's uncommitted changes (the row above its history). */
  | { type: 'workingChanges'; entry: WorkingMessageEntry }
  /** Pin or unpin a commit on the page that shows it (from its context menu). */
  | { type: 'pinCommit'; repoId: string; checkoutId: string; oid: string }
  /** The commit chosen with Select for Compare (any checkout of that repository), or none: its row is marked. */
  | { type: 'compareBase'; repoId: string | null; oid: string | null }
  | { type: 'queryError'; message: string; at: string }
  | { type: 'pagesChanged'; pages: PagesView }
  | { type: 'viewState'; view: unknown }
  | { type: 'trust'; trusted: boolean }
  | { type: 'navigate'; direction: 1 | -1 }
  /** Open pull requests from GitHub (only when the user turned the setting on). */
  | { type: 'pullRequests'; view: GitHubView }
);
