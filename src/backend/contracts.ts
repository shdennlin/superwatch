/** Version-one JSON wire types. Object IDs are full opaque SHA-1/SHA-256 hex strings.
 * Counts and generations are nonnegative safe integers; times are signed safe integers.
 * Runtime input validation lives at each transport boundary, separately from these types.
 */
export type IssueCode =
  | 'uninitialized' | 'missingObject' | 'missingRef' | 'shallow' | 'unborn'
  | 'detached' | 'deadline' | 'cancelled' | 'depthLimit' | 'encoding'
  | 'invalidPath' | 'invalidRoot' | 'invalidRevision' | 'invalidRequest'
  | 'pathEscape' | 'unsupported' | 'corrupt' | 'io' | 'changedDuringRefresh';

export type Field<T> =
  | { state: 'exact'; value: T }
  | { state: 'incomplete'; reason: IssueCode; message: string }
  | { state: 'unavailable'; reason: IssueCode; message: string };

export type Counts = { ref: string; oid: string; ahead: number; behind: number };
/** Counts, like `git status --porcelain --no-renames` lines (an untracked directory counts once). */
export type Status = { staged: number; modified: number; untracked: number; conflicts: number };
export type Commit = {
  oid: string; parents: string[]; time: number; subject: string; refs: string[];
  author: string; authorTime: number;
};
export type Signature = { name: string; email: string; time: number; offset: number };
export type FileChange = {
  path: string; change: 'added' | 'modified' | 'deleted'; entry: 'file' | 'link' | 'submodule';
  additions: number | null; deletions: number | null; binary: boolean;
};
export type FileContent = {
  version: 1; generation: number; repoId: string; checkoutId: string; oid: string; path: string;
  entry: 'file' | 'link' | 'submodule' | 'missing'; binary: boolean; size: number; text: string | null; truncated: boolean;
};
export type WorkingChange = 'added' | 'modified' | 'deleted' | 'untracked' | 'conflicted';
/** One changed path of a working tree; an untracked directory ends with `/`. */
export type WorkingFile = { path: string; change: WorkingChange;
  /** A submodule (gitlink) is its checkout's commit, not a file on disk to diff. */
  entry: 'file' | 'submodule'; staged: boolean; unstaged: boolean };
export type WorkingChanges = {
  version: 1; generation: number; repoId: string; checkoutId: string;
  head: string | null;
  /** The checkout's directory relative to the root, or null outside it. */
  workdir: string | null;
  files: WorkingFile[]; truncated: boolean;
};
/** Paths listed at most (`status::MAX_LISTED` in the core). */
export const MAX_WORKING_FILES = 5_000;
export type CommitDetails = {
  version: 1; generation: number; repoId: string; checkoutId: string; oid: string; parents: string[];
  author: Signature; committer: Signature; message: string; comparedTo: string | null;
  files: FileChange[]; filesTruncated: boolean;
};
export type Pointer = { oid: string; subject: string; date: string; ancestor: Field<boolean> };
/** What removing a linked checkout would lose (`Removal` in the core). */
export type Removal = { headOnRemote: boolean; fresh: boolean; stashes: number; unpushedBranches: number;
  ignored: string[]; ignoredCount: number; patchMerged: boolean };
export type Checkout = {
  /** Absent for the main checkout and when it could not be read. */
  removal?: Removal;
  id: string; repoId: string; label: string;
  /** Checkout directory for display only; never sent back as a request. */
  /** `clone`: a submodule initialized inside a linked worktree of its parent, with its own
   * objects and branches; `label` names that worktree. */
  path: string | null; kind: 'main' | 'worktree' | 'clone';
  branch: Field<string>; head: Field<string>;
  /** Committer time (seconds since the epoch) of HEAD's commit. */
  headTime: Field<number>; status: Field<Status>;
  upstream: Field<Counts>; base: Field<Counts>; locked: boolean; prunable: boolean;
  mismatch: Field<boolean>;
  /** HEAD against the recorded pointer (commits only HEAD / only the pointer reaches). */
  pointerCounts: Field<{ ahead: number; behind: number }>;
  unpushed: Field<{ warning: boolean; count: number; recent: Commit[]; more: number }>;
  /** Newest merged pull requests on the base's first-parent line (local subjects only). */
  pullRequests: Field<PullRequests>;
  /** The hosted repository of the base's remote (or `origin`), credentials dropped. */
  web: WebRemote | null;
};
export type PullRequestMerge = { number: number; subject: string; oid: string; time: number };
export type PullRequests = { recent: PullRequestMerge[]; scanned: number };
export type WebRemote = { host: string; owner: string; name: string };
/** A local branch no checkout has checked out; `merged` into the integration base. */
export type LooseBranch = { name: string; tip: string; merged: boolean };
export type Repository = {
  looseBranches?: LooseBranch[];
  /** When a fetch last ran (seconds since the epoch); absent when it never has. */
  lastFetch?: number;
  id: string; parentId: string | null; relativePath: string; parentCommit: string | null;
  pointer: Field<Pointer> | null; checkouts: Checkout[];
  issues: { code: IssueCode; message: string }[];
};
export type Snapshot = {
  version: 1; generation: number; rootId: string; revision: string; resolvedRevision: string;
  takenAt: string; repositories: Repository[]; partial?: boolean; localOnly: true;
};
export type HistoryMode = 'recent' | 'pointer';
export type History = {
  version: 1; generation: number; repoId: string; checkoutId: string; mode: HistoryMode;
  commits: Commit[]; pointerOid: string | null; checkoutOid: string | null;
  boundary: 'complete' | 'scanLimit' | 'shallow' | 'missingObject'; frontier: string[];
  continuation: string | null;
};
export type Policy = { relativePath: string; base: string };
export type EngineOptions = {
  version: 1; workers: number; cacheBudgetBytes: number; maxRepositories: number;
};
export type NativeRequest = { version: 1; generation: number } & (
  | { op: 'registerRoot'; path: string }
  | { op: 'releaseRoot'; rootId: string }
  | { op: 'snapshot'; rootId: string; revision: string; policies: Policy[]; deadlineMs: number; quick?: boolean }
  | { op: 'history'; rootId: string; repoId: string; checkoutId: string; mode: HistoryMode;
      count: number; radius: number; scanLimit: number; deadlineMs: number; continuation: string | null }
  | { op: 'commitDetails'; rootId: string; repoId: string; checkoutId: string; oid: string;
      /** Compare against this commit instead of the first parent. */
      base: string | null; deadlineMs: number }
  | { op: 'fileContent'; rootId: string; repoId: string; checkoutId: string; oid: string; path: string; deadlineMs: number }
  | { op: 'workingChanges'; rootId: string; repoId: string; checkoutId: string; deadlineMs: number }
);
export type RootRegistration = {
  rootId: string; hashFormats: ('sha1' | 'sha256')[];
  capabilities: ('snapshot' | 'history' | 'worktrees' | 'commitDetails' | 'fileContent' | 'workingChanges')[];
};
export type NativeResponse = { version: 1; requestId: string; generation: number } & (
  | { ok: true; op: 'registerRoot'; data: RootRegistration }
  | { ok: true; op: 'releaseRoot'; data: null }
  | { ok: true; op: 'snapshot'; data: Snapshot }
  | { ok: true; op: 'history'; data: History }
  | { ok: true; op: 'commitDetails'; data: CommitDetails }
  | { ok: true; op: 'fileContent'; data: FileContent }
  | { ok: true; op: 'workingChanges'; data: WorkingChanges }
  | { ok: false; error: { code: IssueCode; message: string } }
);
export interface NativeAddon {
  contractVersion(): number;
  createEngine(optionsJson: string): string;
  request(engineId: string, requestId: string, requestJson: string): Promise<string>;
  cancel(engineId: string, requestId: string): void;
  disposeEngine(engineId: string): Promise<void>;
}
