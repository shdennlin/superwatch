/** Dashboard controller: root/revision selection, focus-gated snapshot refresh and the
 * view state. Free of `vscode` imports so it can be tested with fakes. */
import { RequestAborted, StaleResponse, type BackendClient, type RequestBody } from './backend/client';
import type { CommitDetails, FileContent, IssueCode, NativeResponse, Snapshot, WorkingChanges } from './backend/contracts';
import type { DetailsMessageEntry, WorkingMessageEntry } from './protocol';
import { LiveRefresh, type Clock } from './refresh';
import type { RepositorySettings } from './settings';
import { HistoryCoordinator, historyKey, type HistoryEntry, type HistoryKey } from './snapshot';
import {
  REPO_PAGE_ROWS, initialViews, presentPages, reducePages, visibleHistoryKeys, type PageAction, type PageContext, type PagesView, type SavedViews,
} from './pages/model';
import type { ViewStorage } from './pages/storage';
import { mergeGroups, type RepoGroup } from './pages/groups';

export const SNAPSHOT_DEADLINE_MS = 60_000;
export const DETAILS_DEADLINE_MS = 30_000;

/** A typed native failure (the response itself was valid). */
export class NativeFailure extends Error {
  constructor(readonly code: IssueCode, message: string) {
    super(message);
    this.name = 'NativeFailure';
  }
}

export interface ViewState {
  rootPath: string | null;
  /** The revision the user requested (e.g. HEAD, a tag); the snapshot has the resolved commit. */
  revision: string;
  snapshot: Snapshot | null;
  lastSuccess: string | null;
  lastError: { message: string; at: string } | null;
  /** The panel is shown, so reads run. */
  live: boolean;
}

export interface ControllerDeps {
  /** Show an outline of the repositories while the first snapshot is read. */
  outlineFirst?: boolean;
  client: Pick<BackendClient, 'send' | 'advance' | 'rewind' | 'dispose'>;
  settings: RepositorySettings;
  clock: Clock;
  render(state: ViewState): void;
  /** A visible history changed (ready, error or pending again). */
  renderHistory?(entry: HistoryEntry): void;
  /** Commit details for the selected row (pending, ready or error). */
  renderDetails?(entry: DetailsMessageEntry): void;
  renderWorking?(entry: WorkingMessageEntry): void;
  /** Page tabs or per-page view state changed. */
  renderPages?(pages: PagesView): void;
  /** Durable view storage for a selected root (workspace state only). */
  storageFor?(rootPath: string): ViewStorage;
  notifyError(message: string): void;
  /** Opt-in diagnostics (the superwatch.trace output); a no-op when absent. */
  trace?(event: string, detail: string): void;
  now?: () => Date;
  /** Groups from the `superwatch.repoGroups` setting, with any problems in it. */
  settingsGroups?(): { groups: RepoGroup[]; problems: string[] };
}

export class Controller {
  private rootPath: string | null = null;
  private rootId: string | null = null;
  private revision = 'HEAD';
  /** A requested revision that becomes active only once a snapshot succeeds. */
  private candidate: string | null = null;
  private snapshot: Snapshot | null = null;
  /** The outline shown until the first snapshot lands; nothing is read against it. */
  private preview: Snapshot | null = null;
  private lastSuccess: string | null = null;
  private lastError: { message: string; at: string } | null = null;
  private live = false;
  private disposed = false;
  private views: SavedViews = initialViews();
  private openOnlyRepository = false;
  private storage: ViewStorage | null = null;
  /** The snapshot read in flight, if any (settles, never rejects). */
  private reading: Promise<void> | null = null;
  /** Native snapshot reads issued (diagnostics and focus-gating tests). */
  snapshotReads = 0;
  private storageError: string | null = null;
  private readonly scheduler: LiveRefresh<Snapshot | null>;
  readonly histories: HistoryCoordinator;

  constructor(private readonly deps: ControllerDeps) {
    this.histories = new HistoryCoordinator(
      (generation, body, signal) => deps.client.send(generation, body, signal),
      () => this.renderHistories(),
      undefined,
      (event, detail) => deps.trace?.(event, detail),
    );
    this.scheduler = new LiveRefresh(
      deps.clock,
      (signal, generation) => this.read(signal, generation),
      (result) => this.apply(result),
      (reason) => this.fail(reason),
    );
  }

  get state(): ViewState {
    return {
      rootPath: this.rootPath,
      revision: this.revision,
      snapshot: this.snapshot ?? this.preview,
      lastSuccess: this.lastSuccess,
      lastError: this.lastError,
      live: this.live,
    };
  }

  get root(): string | null {
    return this.rootPath;
  }

  private now(): string {
    return (this.deps.now?.() ?? new Date()).toISOString();
  }

  private render(): void {
    if (!this.disposed) this.deps.render(this.state);
  }

  /** Register `path` natively; on success it replaces the current root. */
  async selectRoot(path: string): Promise<boolean> {
    const response = await this.deps.client.send(0, { op: 'registerRoot', path });
    if (this.disposed) return false;
    if (!response.ok || response.op !== 'registerRoot') {
      const message = response.ok ? 'unexpected response' : response.error.message;
      this.deps.notifyError(`Superwatch cannot use ${path}: ${message}`);
      return false;
    }
    const previous = this.rootId;
    void this.storage?.flush();
    this.storage = this.deps.storageFor?.(path) ?? null;
    const loaded = this.storage?.load();
    this.views = loaded?.views ?? initialViews();
    // First time this root is open: if it turns out to be the only repository, its
    // page is what there is to see (decided on the first snapshot, once).
    this.openOnlyRepository = !loaded || loaded.fresh === true;
    this.storageError = loaded?.error ?? null;
    this.rootId = response.data.rootId;
    this.rootPath = path;
    this.revision = 'HEAD';
    this.candidate = null;
    this.snapshot = null;
    this.preview = null;
    this.lastError = null;
    // Invalidate the old root's generation (aborting its query) before releasing it.
    this.scheduler.refresh();
    this.render();
    this.renderPages();
    if (previous) await this.release(previous);
    return true;
  }

  /** Try a revision; the active snapshot stays until the new one succeeds. */
  selectRevision(revision: string): void {
    const trimmed = revision.trim();
    if (!trimmed) {
      this.deps.notifyError('Superwatch needs a commit-ish revision such as HEAD or a tag.');
      return;
    }
    this.candidate = trimmed;
    this.scheduler.refresh();
  }

  /** Re-send the current state to a (re)loaded webview. */
  refreshView(): void {
    this.render();
    this.renderPages();
  }

  /** The last commit details shown, if ready: the files a diff may be opened for. */
  /** The last working-changes read that succeeded (what the page lists). */
  get shownWorking(): WorkingMessageEntry | null {
    return this.lastWorking?.state === 'ready' ? this.lastWorking : null;
  }

  get shownDetails(): DetailsMessageEntry | null {
    return this.lastDetails?.state === 'ready' ? this.lastDetails : null;
  }

  /** Wait out any snapshot read in flight. While one is, no generation works for a read
   * of objects: the client already drops the shown snapshot's as stale, and the core
   * accepts only its last completed snapshot's. */
  private async settled(): Promise<void> {
    if (!this.reading) return;
    for (let i = 0; i < 10 && this.reading; i++) await this.reading;
    // The scheduler applies the snapshot after the read returns: let that run first.
    await new Promise((resolve) => setTimeout(resolve, 0));
  }

  /** Send a read under the shown snapshot's generation once no refresh is in flight;
   * if a refresh started meanwhile (stale), wait it out and send again (bounded). */
  private async sendSettled(body: RequestBody, signal?: AbortSignal): Promise<{ response: NativeResponse; generation: number }> {
    for (let attempt = 0; ; attempt++) {
      await this.settled();
      if (!this.snapshot || this.disposed) throw new Error('Superwatch has no snapshot to read from');
      const generation = this.snapshot.generation;
      try {
        return { response: await this.deps.client.send(generation, body, signal), generation };
      } catch (reason) {
        if (!(reason instanceof StaleResponse) || attempt >= 2 || signal?.aborted) throw reason;
      }
    }
  }

  /** The file changes from `base` to `oid` (two commits compared), read like details
   * but not shown in the details panel. */
  async compareCommits(repoId: string, checkoutId: string, oid: string, base: string): Promise<CommitDetails> {
    if (!this.rootId || !this.snapshot || this.disposed) throw new Error('Superwatch has no snapshot to read from');
    const { response } = await this.sendSettled({
      op: 'commitDetails', rootId: this.rootId, repoId, checkoutId, oid, base, deadlineMs: DETAILS_DEADLINE_MS,
    });
    if (!response.ok) throw new NativeFailure(response.error.code, response.error.message);
    if (response.op !== 'commitDetails') throw new Error(`unexpected ${response.op} response`);
    return response.data;
  }

  /** One file of one commit for a diff view. */
  async fileContent(repoId: string, checkoutId: string, oid: string, path: string, signal?: AbortSignal): Promise<FileContent> {
    if (!this.rootId || !this.snapshot || this.disposed) throw new Error('Superwatch has no snapshot to read from');
    const { response } = await this.sendSettled({
      op: 'fileContent', rootId: this.rootId, repoId, checkoutId, oid, path, deadlineMs: DETAILS_DEADLINE_MS,
    }, signal);
    if (!response.ok) throw new NativeFailure(response.error.code, response.error.message);
    if (response.op !== 'fileContent') throw new Error(`unexpected ${response.op} response`);
    return response.data;
  }

  /** Re-send every visible history and the last commit details to a (re)loaded
   * webview: it starts empty, and results that have not changed are never re-sent. */
  replayToView(): void {
    this.renderHistories();
    if (this.lastDetails && !this.disposed) this.deps.renderDetails?.(this.lastDetails);
    if (this.lastWorking && !this.disposed) this.deps.renderWorking?.(this.lastWorking);
  }

  get pages(): PagesView {
    return { ...presentPages(this.views, this.pageContext()), storageError: this.storageError,
      groupProblems: this.deps.settingsGroups?.().problems ?? [] };
  }

  get pageOrder(): readonly string[] {
    return this.views.order;
  }

  get customPageIds(): readonly string[] {
    return this.views.pages.map((p) => p.id);
  }

  savedPage(pageId: string) {
    return this.views.pages.find((p) => p.id === pageId);
  }

  /** Every tab change (browser actions and native previous/next) goes through here. */
  applyPage(action: PageAction): void {
    const next = reducePages(this.views, action, this.pageContext());
    if (next === this.views) return;
    this.views = next;
    // Scroll and page switches are frequent: debounce. Everything else is an edit.
    if (action.type === 'setScroll' || action.type === 'select' || action.type === 'navigate') this.storage?.saveLater(next);
    else void this.storage?.saveNow(next);
    this.renderPages();
    this.updateVisibleHistories();
  }

  get savedViews(): SavedViews {
    return this.views;
  }

  /** Apply a validated, previewed import as one write. */
  async applyImported(next: SavedViews): Promise<void> {
    this.views = next;
    await this.storage?.saveNow(next);
    this.renderPages();
    this.updateVisibleHistories();
  }

  /** Clear this root's saved views only, then show the built-in pages again. */
  async resetViews(): Promise<void> {
    await this.storage?.reset();
    this.views = initialViews();
    this.storageError = null;
    this.renderPages();
    this.updateVisibleHistories();
  }

  /** The snapshot and the merged groups (workspace groups override settings ones). */
  private pageContext(): PageContext {
    return { snapshot: this.snapshot ?? this.preview, groups: mergeGroups(this.views.groups, this.deps.settingsGroups?.().groups ?? []) };
  }

  /** Workspace and settings groups, merged. */
  get groups(): RepoGroup[] {
    return [...(this.pageContext().groups ?? [])];
  }

  /** The `superwatch.repoGroups` setting changed: re-present pages and their histories. */
  groupsChanged(): void {
    this.renderPages();
    this.updateVisibleHistories();
  }

  /** Histories needed by the active page; switching pages cancels the others. */
  private updateVisibleHistories(): void {
    this.showHistories(visibleHistoryKeys(this.views, this.pageContext()));
  }

  /** Load more rows for a visible recent graph of `repoId`/`checkoutId`. */
  loadMoreFor(repoId: string, checkoutId: string, page = REPO_PAGE_ROWS): void {
    const key = this.visible.find((k) => k.repoId === repoId && k.checkoutId === checkoutId && k.mode === 'recent');
    if (key) this.loadMore(key, page);
    else this.deps.trace?.('loadMore dropped', `${repoId}#${checkoutId} page=${page} reason=not-visible visible=${this.visible.length}`);
  }

  private renderPages(): void {
    if (!this.disposed) this.deps.renderPages?.(this.pages);
  }

  /** Re-read with the current configuration (e.g. after a policy change). */
  refresh(): void {
    this.scheduler.refresh();
  }

  setLive(live: boolean): void {
    this.live = live;
    // Hiding cancels history work too; displayed results stay, no background I/O.
    if (!live) this.histories.cancelAll();
    this.scheduler.setLive(live);
    this.render();
  }

  /** Whether someone is at the panel: a shown but unattended one reads less often. */
  setAttended(attended: boolean): void {
    this.scheduler.setAttended(attended);
  }

  /** The histories visible on the current page(s); duplicates share one request. */
  showHistories(keys: HistoryKey[]): void {
    if (this.live) this.histories.require(keys);
    this.visible = keys;
  }

  loadMore(key: HistoryKey, page: number): void {
    if (this.live) this.histories.loadMore(key, page);
    else this.deps.trace?.('loadMore dropped', `${historyKey(key)} page=${page} reason=not-live`);
  }

  private visible: HistoryKey[] = [];
  private details: AbortController | null = null;
  private lastDetails: DetailsMessageEntry | null = null;
  /** Native commit-details reads issued (diagnostics). */
  detailsReads = 0;

  /** Read one commit's details for the current generation; a newer selection
   * cancels the previous read. Only user selections trigger it. */
  async commitDetails(repoId: string, checkoutId: string, oid: string): Promise<void> {
    if (!this.rootId || !this.snapshot || this.disposed) return;
    this.details?.abort();
    const abort = new AbortController();
    this.details = abort;
    const generation = this.snapshot.generation;
    const base = { repoId, checkoutId, oid, generation };
    const emit = (entry: DetailsMessageEntry) => {
      if (this.disposed || this.details !== abort) return;
      this.lastDetails = entry;
      this.deps.renderDetails?.(entry);
    };
    emit({ ...base, state: 'pending', details: null, error: null });
    this.detailsReads += 1;
    try {
      const { response } = await this.sendSettled({
        op: 'commitDetails', rootId: this.rootId, repoId, checkoutId, oid, base: null, deadlineMs: DETAILS_DEADLINE_MS,
      }, abort.signal);
      if (!response.ok) emit({ ...base, state: 'error', details: null, error: response.error });
      else if (response.op === 'commitDetails') emit({ ...base, state: 'ready', details: response.data, error: null });
    } catch (reason) {
      if (reason instanceof RequestAborted) return;
      // Never left pending: a read that kept going stale says so.
      emit({ ...base, state: 'error', details: null,
        error: { code: 'corrupt', message: reason instanceof Error ? reason.message : String(reason) } });
    }
  }

  /** A checkout's uncommitted changes, read on demand (not shown on the page). */
  async readWorking(repoId: string, checkoutId: string): Promise<WorkingChanges> {
    if (!this.rootId || !this.snapshot || this.disposed) throw new Error('Superwatch has no snapshot to read from');
    const { response } = await this.sendSettled({
      op: 'workingChanges', rootId: this.rootId, repoId, checkoutId, deadlineMs: DETAILS_DEADLINE_MS,
    });
    if (!response.ok) throw new NativeFailure(response.error.code, response.error.message);
    if (response.op !== 'workingChanges') throw new Error(`unexpected ${response.op} response`);
    return response.data;
  }

  private working: AbortController | null = null;
  private lastWorking: WorkingMessageEntry | null = null;

  /** List one checkout's uncommitted changes for the current generation (asked by the
   * page when its Uncommitted Changes row is selected); a newer ask cancels this one. */
  async workingChanges(repoId: string, checkoutId: string): Promise<void> {
    if (!this.rootId || !this.snapshot || this.disposed) return;
    this.working?.abort();
    const abort = new AbortController();
    this.working = abort;
    const base = { repoId, checkoutId, generation: this.snapshot.generation };
    const emit = (entry: WorkingMessageEntry) => {
      if (this.disposed || this.working !== abort) return;
      this.lastWorking = entry;
      this.deps.renderWorking?.(entry);
    };
    emit({ ...base, state: 'pending', changes: null, error: null });
    try {
      const { response } = await this.sendSettled({
        op: 'workingChanges', rootId: this.rootId, repoId, checkoutId, deadlineMs: DETAILS_DEADLINE_MS,
      }, abort.signal);
      if (!response.ok) emit({ ...base, state: 'error', changes: null, error: response.error });
      else if (response.op === 'workingChanges') emit({ ...base, state: 'ready', changes: response.data, error: null });
    } catch (reason) {
      if (reason instanceof RequestAborted) return;
      emit({ ...base, state: 'error', changes: null,
        error: { code: 'corrupt', message: reason instanceof Error ? reason.message : String(reason) } });
    }
  }

  private renderHistories(): void {
    if (this.disposed || !this.deps.renderHistory) return;
    for (const key of this.visible) {
      const entry = this.histories.get(key);
      if (entry) this.deps.renderHistory(entry);
    }
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.details?.abort();
    // Persist the latest view state without delaying native disposal.
    void this.storage?.flush();
    this.scheduler.dispose();
    if (this.rootId) await this.release(this.rootId).catch(() => undefined);
    await this.deps.client.dispose();
  }

  private async release(rootId: string): Promise<void> {
    await this.deps.client.send(0, { op: 'releaseRoot', rootId }).catch(() => undefined);
  }

  private async read(signal: AbortSignal, generation: number): Promise<Snapshot | null> {
    if (!this.rootId || !this.rootPath) return null;
    this.snapshotReads += 1;
    this.deps.client.advance(generation);
    let done: () => void = () => undefined;
    const reading = new Promise<void>((resolve) => { done = resolve; });
    this.reading = reading;
    let response: NativeResponse;
    try {
      // Nothing on screen yet: draw the rows first, then read what goes in them.
      if (this.deps.outlineFirst && !this.snapshot && !this.preview) {
        const outline = await this.deps.client.send(generation, {
          op: 'snapshot', rootId: this.rootId, revision: this.candidate ?? this.revision,
          policies: this.deps.settings.policies(this.rootPath), deadlineMs: SNAPSHOT_DEADLINE_MS, quick: true,
        }, signal);
        if (outline.ok && outline.op === 'snapshot' && !signal.aborted) {
          this.preview = outline.data;
          this.renderPages();
          this.render();
        }
      }
      response = await this.deps.client.send(generation, {
        op: 'snapshot',
        rootId: this.rootId,
        revision: this.candidate ?? this.revision,
        policies: this.deps.settings.policies(this.rootPath),
        deadlineMs: SNAPSHOT_DEADLINE_MS,
      }, signal);
    } catch (reason) {
      if (reason instanceof RequestAborted) this.stopped(generation, reason.answer);
      else this.didNotLand(generation);
      throw reason;
    } finally {
      if (this.reading === reading) this.reading = null;
      done();
    }
    if (!response.ok || response.op !== 'snapshot') {
      this.didNotLand(generation);
      if (!response.ok) throw new NativeFailure(response.error.code, response.error.message);
      throw new Error(`unexpected ${response.op} response`);
    }
    return response.data;
  }

  /** A snapshot read that failed (the core answered with an error, or the reply was
   * unusable) changes nothing shown: reads under the shown snapshot are current again,
   * and histories that went stale waiting for it are read now instead of waiting for
   * the next snapshot to succeed. A stopped read is not this (see read()). */
  private didNotLand(generation: number): void {
    this.deps.client.rewind(generation, this.snapshot?.generation ?? 0);
    this.histories.retryStale();
  }

  /** A snapshot read stopped by blur or a restart. Follow-up reads (a diff opened from
   * the panel, details) must go out under the snapshot the core now holds: if it
   * finished before it saw the cancel, that one is its latest and is shown (no history
   * is read for it: none may start while unfocused, and a restart reads again at once);
   * otherwise the core kept the shown one, which is current again. */
  private stopped(generation: number, answer: NativeResponse | undefined): void {
    if (answer?.ok && answer.op === 'snapshot') this.apply(answer.data, false);
    else this.deps.client.rewind(generation, this.snapshot?.generation ?? 0);
  }

  /** Show a snapshot; `readHistories` false only marks the graphs stale (read when the
   * next snapshot lands). */
  private apply(snapshot: Snapshot | null, readHistories = true): void {
    if (!snapshot || !this.rootId) return;
    this.snapshot = snapshot;
    this.preview = null;
    // Summary renders first; visible graphs follow under the same generation.
    this.histories.setSnapshot(this.rootId, snapshot, readHistories);
    if (readHistories) this.histories.require(this.visible);
    if (this.candidate) {
      this.revision = this.candidate;
      this.candidate = null;
    }
    this.lastSuccess = this.now();
    this.lastError = null;
    this.render();
    // Tab labels and availability follow the new snapshot.
    this.renderPages();
    if (readHistories) this.updateVisibleHistories();
    if (readHistories && this.openOnlyRepository) this.openTheOnlyRepository(snapshot);
  }

  /** A root with no other repository (none recorded, none in its folder) opens on its
   * own page instead of a one-row Overview; Overview stays a tab away, and choosing it
   * is saved like any page choice. */
  private openTheOnlyRepository(snapshot: Snapshot): void {
    this.openOnlyRepository = false;
    if (snapshot.repositories.length !== 1) return;
    const [only] = snapshot.repositories;
    const main = only.checkouts.find((c) => c.kind === 'main') ?? only.checkouts[0];
    if (main) this.applyPage({ type: 'openDetail', checkoutId: main.id });
  }

  private fail(reason: unknown): void {
    if (reason instanceof NativeFailure && reason.code === 'invalidRevision' && this.candidate) {
      // Keep the active valid snapshot and revision; tell the user once.
      this.deps.notifyError(`Superwatch cannot resolve revision ${this.candidate}: ${reason.message}`);
      this.candidate = null;
      this.render();
      return;
    }
    this.lastError = { message: reason instanceof Error ? reason.message : String(reason), at: this.now() };
    this.render();
  }
}
