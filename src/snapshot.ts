/** Summary snapshots and visible-history coordination.
 *
 * The snapshot owns one generation. Pages ask for histories by key (repo, checkout,
 * mode, row count); identical keys from several pages share one native request, and a
 * response can only update the entry of its own key and generation, so a reply can
 * never land in another graph. Keys that are no longer visible have their requests
 * cancelled. A snapshot whose repository data changed invalidates every history and
 * continuation; an identical one keeps what is displayed without re-querying. */
import type { Commit, NativeResponse, History, HistoryMode, Repository, Snapshot } from './backend/contracts';
import { RequestAborted, StaleResponse, type RequestBody } from './backend/client';

export interface HistoryKey {
  repoId: string;
  checkoutId: string;
  mode: HistoryMode;
  /** Recent mode: rows to show. */
  count: number;
  /** Pointer mode: rows above and below the pointer. */
  radius: number;
}

export interface HistoryEntry {
  key: HistoryKey;
  generation: number;
  state: 'pending' | 'ready' | 'error';
  history?: History;
  error?: { code: string; message: string };
}

export interface HistoryOptions {
  scanLimit: number;
  deadlineMs: number;
}

/** The most rows one history request may ask for (MAX_HISTORY_ROWS in the native core).
 * A graph grown by Load more can be longer, and is then read in several requests. */
const MAX_REQUEST_ROWS = 2_000;

export const DEFAULT_HISTORY: HistoryOptions = { scanLimit: 20_000, deadlineMs: 30_000 };

type Send = (generation: number, body: RequestBody, signal?: AbortSignal) => Promise<NativeResponse>;

export function historyKey(key: HistoryKey): string {
  return [key.repoId, key.checkoutId, key.mode, String(key.count), String(key.radius)].join('\u0000');
}

/** Every discovered repository, root and nested included, independent of open tabs. */
export function allWall(snapshot: Snapshot): Repository[] {
  return snapshot.repositories;
}

interface Slot extends HistoryEntry {
  controller?: AbortController;
  /** Shown, but older than its repository's current state: read again when visible. */
  stale?: boolean;
}

/** What a repository's history depends on: everything in the snapshot except the
 * working-tree status counts (editing a file changes those, never the commits). */
export function historySignature(repo: Repository): string {
  return JSON.stringify(repo, (key, value) => (key === 'status' ? undefined : value));
}

export class HistoryCoordinator {
  private rootId: string | null = null;
  private generation = -1;
  private signatures = new Map<string, string>();
  private slots = new Map<string, Slot>();
  private required = new Map<string, HistoryKey>();
  /** Native history requests issued (for tests and diagnostics). */
  requests = 0;

  constructor(
    private readonly send: Send,
    private readonly changed: (key: string) => void,
    private readonly options: HistoryOptions = DEFAULT_HISTORY,
    /** Opt-in diagnostics (the superwatch.trace output); a no-op by default. */
    private readonly trace: (event: string, detail: string) => void = () => undefined,
  ) {}

  /** A commit of one checkout from any loaded history (the host's own copy). */
  findCommit(repoId: string, checkoutId: string, oid: string): Commit | undefined {
    for (const slot of this.slots.values()) {
      if (slot.key.repoId !== repoId || slot.key.checkoutId !== checkoutId) continue;
      const found = slot.history?.commits.find((c) => c.oid === oid);
      if (found) return found;
    }
    return undefined;
  }

  get(key: HistoryKey): HistoryEntry | undefined {
    const slot = this.slots.get(historyKey(key));
    if (!slot) return undefined;
    const { controller: _controller, stale: _stale, ...entry } = slot;
    return entry;
  }

  /** A new snapshot: only histories of repositories whose history-relevant state changed
   * are read again, and they keep showing their previous graph until the new one arrives
   * (no "Loading" flash). Hidden ones are marked stale and read when shown again.
   * `start` false only marks them (a snapshot taken over while no read may start). */
  setSnapshot(rootId: string, snapshot: Snapshot, start = true): void {
    const rootChanged = rootId !== this.rootId;
    const signatures = new Map(snapshot.repositories.map((r) => [r.id, historySignature(r)]));
    this.rootId = rootId;
    this.generation = snapshot.generation;
    for (const [key, slot] of this.slots) {
      if (rootChanged || !signatures.has(slot.key.repoId)) this.drop(key);
      // Pending work belongs to the previous generation either way, and a failed read
      // gets another try with each new snapshot (a passing problem never sticks).
      else if (slot.state === 'pending' || slot.state === 'error'
        || signatures.get(slot.key.repoId) !== this.signatures.get(slot.key.repoId)) this.invalidate(key);
    }
    this.signatures = signatures;
    if (start) this.startRequired();
  }

  /** The keys visible right now; others' in-flight requests are cancelled (keeping what
   * they showed). Missing or stale visible ones are read. */
  require(keys: HistoryKey[]): void {
    const next = new Map(keys.map((key) => [historyKey(key), key]));
    for (const [key, slot] of this.slots) {
      if (!next.has(key) && slot.state === 'pending') this.invalidate(key);
    }
    this.required = next;
    this.startRequired();
  }

  /** Read visible stale slots again under the current generation (a newer snapshot
   * read failed, so no setSnapshot will come to do it). */
  retryStale(): void {
    this.startRequired();
  }

  private startRequired(): void {
    if (this.rootId === null) return;
    for (const [key, value] of this.required) {
      const slot = this.slots.get(key);
      if (!slot) this.start(key, value, null);
      else if (slot.stale) {
        // Read again as many rows as were shown (Load more included), over the old graph.
        const previous = slot.history;
        this.start(key, value, null, Math.max(value.count, previous?.commits.length ?? 0), previous);
      }
    }
  }

  /** Extend a ready recent graph by `page` rows; the token is used only in its generation. */
  loadMore(key: HistoryKey, page: number): void {
    const id = historyKey(key);
    const slot = this.slots.get(id);
    const where = `${id} page=${page} coordinatorGen=${this.generation}`;
    if (!slot) { this.trace('loadMore dropped', `${where} reason=no-slot`); return; }
    if (slot.state !== 'ready' || !slot.history) {
      this.trace('loadMore dropped', `${where} reason=state-${slot.state} slotGen=${slot.generation} hasHistory=${slot.history !== undefined}`);
      return;
    }
    const sameGeneration = slot.generation === this.generation;
    const token = sameGeneration ? slot.history.continuation : null;
    if (sameGeneration && token === null) {
      this.trace('loadMore dropped', `${where} reason=no-token slotGen=${slot.generation} rows=${slot.history.commits.length}`);
      return; // nothing more to load
    }
    const rows = slot.history.commits.length;
    this.trace('loadMore start', `${where} slotGen=${slot.generation} rows=${rows} token=${token ?? 'none'}`);
    this.start(id, key, token, token ? page : rows + page, slot.history);
  }

  /** On blur: stop every outstanding query, keep displayed results. */
  cancelAll(): void {
    for (const [key, slot] of this.slots) if (slot.state === 'pending') this.invalidate(key);
  }

  /** Stop a read and mark the slot stale, keeping a graph it already had; a slot with
   * nothing to show is removed. */
  private invalidate(key: string): void {
    const slot = this.slots.get(key);
    if (!slot) return;
    slot.controller?.abort();
    slot.controller = undefined;
    if (!slot.history) { this.slots.delete(key); return; }
    slot.state = 'ready';
    slot.error = undefined;
    slot.stale = true;
  }

  private drop(key: string): void {
    this.slots.get(key)?.controller?.abort();
    this.slots.delete(key);
  }

  private start(id: string, key: HistoryKey, continuation: string | null, count = key.count, previous?: History): void {
    if (this.rootId === null) return;
    const controller = new AbortController();
    const slot: Slot = { key, generation: this.generation, state: 'pending', controller, history: previous };
    this.slots.set(id, slot);
    this.requests += 1;
    const generation = this.generation;
    this.send(generation, {
      op: 'history',
      rootId: this.rootId,
      repoId: key.repoId,
      checkoutId: key.checkoutId,
      mode: key.mode,
      count: Math.min(count, MAX_REQUEST_ROWS),
      radius: key.radius,
      scanLimit: this.options.scanLimit,
      deadlineMs: this.options.deadlineMs,
      continuation,
    }, controller.signal).then((response) => {
      if (this.slots.get(id) !== slot || generation !== this.generation) return;
      slot.controller = undefined;
      if (!response.ok) {
        slot.state = 'error';
        slot.error = response.error;
      } else if (response.op === 'history') {
        const rest = count - MAX_REQUEST_ROWS;
        const next = response.data.continuation;
        if (rest > 0 && next !== null) {
          this.start(id, key, next, rest, previous); // the old graph stays until all rows are in
          return;
        }
        slot.state = 'ready';
        // Continued pages are recomputed from the captured tips as a full prefix.
        slot.history = response.data;
      }
      this.changed(id);
    }, (reason: unknown) => {
      if (reason instanceof RequestAborted || this.slots.get(id) !== slot) return;
      if (reason instanceof StaleResponse) {
        // A newer snapshot read began while this one was out: not an error. Keep what
        // was shown and read again once that snapshot lands (setSnapshot restarts it).
        slot.controller = undefined;
        slot.stale = true;
        if (slot.history) { slot.state = 'ready'; this.changed(id); }
        return;
      }
      slot.controller = undefined;
      slot.state = 'error';
      slot.error = { code: 'io', message: reason instanceof Error ? reason.message : String(reason) };
      this.changed(id);
    });
  }
}
