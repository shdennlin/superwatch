/** Complete runtime validation of version-one native responses. Nothing from the
 * native boundary is cast; every nested field is checked with its path, mirroring
 * the Rust contract (`native/core/src/model.rs`). */
import type {
  Checkout, Commit, CommitDetails, Counts, Field, FileChange, FileContent, History, IssueCode, NativeResponse,
  WorkingChanges,
  Pointer, Repository, RootRegistration, Signature, Snapshot, Status,
} from './contracts';
import { MAX_WORKING_FILES } from './contracts';

export class DecodeError extends Error {
  constructor(readonly path: string, reason: string) {
    super(`${path}: ${reason}`);
    this.name = 'DecodeError';
  }
}

export interface DecodeOptions {
  /** Object-ID lengths allowed by the negotiated hash formats (40 = SHA-1, 64 = SHA-256). */
  hashLengths: readonly number[];
}

export const MAX_RESPONSE_CHARS = 64 * 1024 * 1024;
export const MAX_STRING = 65_536;
export const MAX_ARRAY = 20_000;
/** File text for a diff view (the engine cuts text at 4 MiB). */
export const MAX_CONTENT_CHARS = 4_200_000;

const ISSUE_CODES: readonly IssueCode[] = [
  'uninitialized', 'missingObject', 'missingRef', 'shallow', 'unborn', 'detached', 'deadline',
  'cancelled', 'depthLimit', 'encoding', 'invalidPath', 'invalidRoot', 'invalidRevision',
  'invalidRequest', 'pathEscape', 'unsupported', 'corrupt', 'io', 'changedDuringRefresh',
];

type Json = unknown;
type Obj = Record<string, Json>;

function fail(path: string, reason: string): never {
  throw new DecodeError(path, reason);
}

/** An object with exactly `keys` (all required). */
function object(value: Json, path: string, keys: readonly string[]): Obj {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) fail(path, 'must be an object');
  const obj = value as Obj;
  for (const key of Object.keys(obj)) if (!keys.includes(key)) fail(`${path}.${key}`, `unknown field ${key}`);
  for (const key of keys) if (!(key in obj)) fail(`${path}.${key}`, 'is required');
  return obj;
}

function string(value: Json, path: string, max = MAX_STRING): string {
  if (typeof value !== 'string') fail(path, 'must be a string');
  if (value.length > max) fail(path, `exceeds ${max} characters`);
  return value;
}

function nonEmpty(value: Json, path: string): string {
  const s = string(value, path);
  if (s.length === 0) fail(path, 'must not be empty');
  return s;
}

function boolean(value: Json, path: string): boolean {
  if (typeof value !== 'boolean') fail(path, 'must be a boolean');
  return value;
}

function unsigned(value: Json, path: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    fail(path, 'must be a nonnegative safe integer');
  }
  return value;
}

function signed(value: Json, path: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) fail(path, 'must be a safe integer');
  return value;
}

function oneOf<T extends string>(value: Json, path: string, allowed: readonly T[]): T {
  if (typeof value !== 'string' || !(allowed as readonly string[]).includes(value)) {
    fail(path, `must be one of ${allowed.join(', ')}`);
  }
  return value as T;
}

function array<T>(value: Json, path: string, item: (v: Json, p: string) => T, max = MAX_ARRAY): T[] {
  if (!Array.isArray(value)) fail(path, 'must be an array');
  if (value.length > max) fail(path, `exceeds ${max} items`);
  return value.map((v, i) => item(v, `${path}[${i}]`));
}

/** A plain host name or path segment, as the core emits it (see `pulls::web_part`). */
function webPart(value: Json, path: string, host: boolean): string {
  const text = string(value, path, host ? 253 : 100);
  const pattern = host ? /^[A-Za-z0-9.-]+$/ : /^[A-Za-z0-9._-]+$/;
  if (!pattern.test(text) || text === '.' || text === '..') fail(path, 'must be a plain host or path segment');
  return text;
}

function nullable<T>(value: Json, path: string, item: (v: Json, p: string) => T): T | null {
  return value === null ? null : item(value, path);
}

/** A path in a repository's tree as git stores it (mirror of `validate_tree_path`): no
 * escapes, but backslashes and a colon are legal file-name characters here. */
function treePath(value: Json, path: string): string {
  const s = string(value, path, 4096);
  const bad = s.length === 0 || s.includes('\0') || s.startsWith('/')
    || s.split('/').some((part) => part === '' || part === '.' || part === '..');
  if (bad) fail(path, 'must be a relative slash-separated path in the tree');
  return s;
}

function relativePath(value: Json, path: string): string {
  const s = string(value, path, 4096);
  if (s === '.') return s;
  const bad = s.length === 0 || /[\\\0]/.test(s) || s.startsWith('/') || s[1] === ':'
    || s.split('/').some((part) => part === '' || part === '.' || part === '..');
  if (bad) fail(path, "must be '.' or a relative slash-separated path without escapes");
  return s;
}

class Decoder {
  constructor(private readonly options: DecodeOptions) {}

  oid = (value: Json, path: string): string => {
    const s = string(value, path, 64);
    if (!this.options.hashLengths.includes(s.length) || !/^[0-9a-f]+$/i.test(s)) {
      fail(path, `must be a full object ID of length ${this.options.hashLengths.join(' or ')}`);
    }
    return s;
  };

  field<T>(value: Json, path: string, inner: (v: Json, p: string) => T): Field<T> {
    if (typeof value !== 'object' || value === null) fail(path, 'must be a field object');
    const state = oneOf((value as Obj).state, `${path}.state`, ['exact', 'incomplete', 'unavailable'] as const);
    if (state === 'exact') {
      const obj = object(value, path, ['state', 'value']);
      return { state, value: inner(obj.value, `${path}.value`) };
    }
    const obj = object(value, path, ['state', 'reason', 'message']);
    return {
      state,
      reason: oneOf(obj.reason, `${path}.reason`, ISSUE_CODES),
      message: string(obj.message, `${path}.message`),
    };
  }

  commit = (value: Json, path: string): Commit => {
    const obj = object(value, path, ['oid', 'parents', 'time', 'subject', 'refs', 'author', 'authorTime']);
    return {
      oid: this.oid(obj.oid, `${path}.oid`),
      parents: array(obj.parents, `${path}.parents`, this.oid, 64),
      time: signed(obj.time, `${path}.time`),
      subject: string(obj.subject, `${path}.subject`),
      refs: array(obj.refs, `${path}.refs`, (v, p) => string(v, p, 4096), 1024),
      author: string(obj.author, `${path}.author`, 4096),
      authorTime: signed(obj.authorTime, `${path}.authorTime`),
    };
  };

  signature = (value: Json, path: string): Signature => {
    const obj = object(value, path, ['name', 'email', 'time', 'offset']);
    return {
      name: string(obj.name, `${path}.name`, 4096),
      email: string(obj.email, `${path}.email`, 4096),
      time: signed(obj.time, `${path}.time`),
      offset: signed(obj.offset, `${path}.offset`),
    };
  };

  file = (value: Json, path: string): FileChange => {
    const obj = object(value, path, ['path', 'change', 'entry', 'additions', 'deletions', 'binary']);
    return {
      path: nonEmpty(obj.path, `${path}.path`),
      change: oneOf(obj.change, `${path}.change`, ['added', 'modified', 'deleted'] as const),
      entry: oneOf(obj.entry, `${path}.entry`, ['file', 'link', 'submodule'] as const),
      additions: nullable(obj.additions, `${path}.additions`, unsigned),
      deletions: nullable(obj.deletions, `${path}.deletions`, unsigned),
      binary: boolean(obj.binary, `${path}.binary`),
    };
  };

  content = (value: Json, path: string): FileContent => {
    const obj = object(value, path, [
      'version', 'generation', 'repoId', 'checkoutId', 'oid', 'path', 'entry', 'binary', 'size', 'text', 'truncated',
    ]);
    if (obj.version !== 1) fail(`${path}.version`, 'must be 1');
    return {
      version: 1,
      generation: unsigned(obj.generation, `${path}.generation`),
      repoId: nonEmpty(obj.repoId, `${path}.repoId`),
      checkoutId: nonEmpty(obj.checkoutId, `${path}.checkoutId`),
      oid: this.oid(obj.oid, `${path}.oid`),
      path: treePath(obj.path, `${path}.path`),
      entry: oneOf(obj.entry, `${path}.entry`, ['file', 'link', 'submodule', 'missing'] as const),
      binary: boolean(obj.binary, `${path}.binary`),
      size: unsigned(obj.size, `${path}.size`),
      text: nullable(obj.text, `${path}.text`, (v, p) => string(v, p, MAX_CONTENT_CHARS)),
      truncated: boolean(obj.truncated, `${path}.truncated`),
    };
  };

  working = (value: Json, path: string): WorkingChanges => {
    const obj = object(value, path, ['version', 'generation', 'repoId', 'checkoutId', 'head', 'workdir', 'files', 'truncated']);
    if (obj.version !== 1) fail(`${path}.version`, 'must be 1');
    return {
      version: 1,
      generation: unsigned(obj.generation, `${path}.generation`),
      repoId: nonEmpty(obj.repoId, `${path}.repoId`),
      checkoutId: nonEmpty(obj.checkoutId, `${path}.checkoutId`),
      head: nullable(obj.head, `${path}.head`, (v, p) => this.oid(v, p)),
      workdir: nullable(obj.workdir, `${path}.workdir`, relativePath),
      files: array(obj.files, `${path}.files`, (v, p) => {
        const file = object(v, p, ['path', 'change', 'entry', 'staged', 'unstaged']);
        const raw = string(file.path, `${p}.path`, 4096 + 1);
        // An untracked directory is listed as `dir/`; the rest must be a plain path.
        const dir = raw.endsWith('/');
        const bare = treePath(dir ? raw.slice(0, -1) : raw, `${p}.path`);
        return {
          path: dir ? `${bare}/` : bare,
          change: oneOf(file.change, `${p}.change`, ['added', 'modified', 'deleted', 'untracked', 'conflicted'] as const),
          entry: oneOf(file.entry, `${p}.entry`, ['file', 'submodule'] as const),
          staged: boolean(file.staged, `${p}.staged`),
          unstaged: boolean(file.unstaged, `${p}.unstaged`),
        };
      }, MAX_WORKING_FILES),
      truncated: boolean(obj.truncated, `${path}.truncated`),
    };
  };

  details = (value: Json, path: string): CommitDetails => {
    const obj = object(value, path, [
      'version', 'generation', 'repoId', 'checkoutId', 'oid', 'parents', 'author', 'committer', 'message',
      'comparedTo', 'files', 'filesTruncated',
    ]);
    if (obj.version !== 1) fail(`${path}.version`, 'must be 1');
    return {
      version: 1,
      generation: unsigned(obj.generation, `${path}.generation`),
      repoId: nonEmpty(obj.repoId, `${path}.repoId`),
      checkoutId: nonEmpty(obj.checkoutId, `${path}.checkoutId`),
      oid: this.oid(obj.oid, `${path}.oid`),
      parents: array(obj.parents, `${path}.parents`, this.oid, 64),
      author: this.signature(obj.author, `${path}.author`),
      committer: this.signature(obj.committer, `${path}.committer`),
      message: string(obj.message, `${path}.message`),
      comparedTo: nullable(obj.comparedTo, `${path}.comparedTo`, this.oid),
      files: array(obj.files, `${path}.files`, this.file, 1000),
      filesTruncated: boolean(obj.filesTruncated, `${path}.filesTruncated`),
    };
  };

  counts = (value: Json, path: string): Counts => {
    const obj = object(value, path, ['ref', 'oid', 'ahead', 'behind']);
    return {
      ref: nonEmpty(obj.ref, `${path}.ref`),
      oid: this.oid(obj.oid, `${path}.oid`),
      ahead: unsigned(obj.ahead, `${path}.ahead`),
      behind: unsigned(obj.behind, `${path}.behind`),
    };
  };

  status = (value: Json, path: string): Status => {
    const obj = object(value, path, ['staged', 'modified', 'untracked', 'conflicts']);
    return {
      staged: unsigned(obj.staged, `${path}.staged`),
      modified: unsigned(obj.modified, `${path}.modified`),
      untracked: unsigned(obj.untracked, `${path}.untracked`),
      conflicts: unsigned(obj.conflicts, `${path}.conflicts`),
    };
  };

  pointer = (value: Json, path: string): Pointer => {
    const obj = object(value, path, ['oid', 'subject', 'date', 'ancestor']);
    return {
      oid: this.oid(obj.oid, `${path}.oid`),
      subject: string(obj.subject, `${path}.subject`),
      date: string(obj.date, `${path}.date`, 64),
      ancestor: this.field(obj.ancestor, `${path}.ancestor`, boolean),
    };
  };

  private removal = (value: Json, path: string) => {
    const obj = object(value, path, ['headOnRemote', 'fresh', 'stashes', 'unpushedBranches', 'ignored', 'ignoredCount', 'patchMerged']);
    return {
      headOnRemote: boolean(obj.headOnRemote, `${path}.headOnRemote`),
      fresh: boolean(obj.fresh, `${path}.fresh`),
      stashes: unsigned(obj.stashes, `${path}.stashes`),
      unpushedBranches: unsigned(obj.unpushedBranches, `${path}.unpushedBranches`),
      ignored: array(obj.ignored, `${path}.ignored`, (v, p) => string(v, p, 4096), 16),
      ignoredCount: unsigned(obj.ignoredCount, `${path}.ignoredCount`),
      patchMerged: boolean(obj.patchMerged, `${path}.patchMerged`),
    };
  };

  checkout = (value: Json, path: string): Checkout => {
    const obj = object(value, path, [
      'id', 'repoId', 'label', 'path', 'kind', 'branch', 'head', 'headTime', 'status', 'upstream', 'base', 'locked',
      'prunable', 'mismatch', 'pointerCounts', 'unpushed', 'pullRequests', 'web',
      ...(typeof value === 'object' && value !== null && 'removal' in value ? ['removal'] : []),
    ]);
    return {
      ...(obj.removal === undefined ? {} : { removal: this.removal(obj.removal, `${path}.removal`) }),
      id: nonEmpty(obj.id, `${path}.id`),
      repoId: nonEmpty(obj.repoId, `${path}.repoId`),
      label: string(obj.label, `${path}.label`),
      path: nullable(obj.path, `${path}.path`, (v, p) => string(v, p, 4096)),
      kind: oneOf(obj.kind, `${path}.kind`, ['main', 'worktree', 'clone'] as const),
      branch: this.field(obj.branch, `${path}.branch`, (v, p) => string(v, p, 4096)),
      head: this.field(obj.head, `${path}.head`, this.oid),
      headTime: this.field(obj.headTime, `${path}.headTime`, (v, p) => signed(v, p)),
      status: this.field(obj.status, `${path}.status`, this.status),
      upstream: this.field(obj.upstream, `${path}.upstream`, this.counts),
      base: this.field(obj.base, `${path}.base`, this.counts),
      locked: boolean(obj.locked, `${path}.locked`),
      prunable: boolean(obj.prunable, `${path}.prunable`),
      mismatch: this.field(obj.mismatch, `${path}.mismatch`, boolean),
      pointerCounts: this.field(obj.pointerCounts, `${path}.pointerCounts`, (v, p) => {
        const c = object(v, p, ['ahead', 'behind']);
        return { ahead: unsigned(c.ahead, `${p}.ahead`), behind: unsigned(c.behind, `${p}.behind`) };
      }),
      unpushed: this.field(obj.unpushed, `${path}.unpushed`, (v, p) => {
        const u = object(v, p, ['warning', 'count', 'recent', 'more']);
        return {
          warning: boolean(u.warning, `${p}.warning`),
          count: unsigned(u.count, `${p}.count`),
          recent: array(u.recent, `${p}.recent`, this.commit, 5),
          more: unsigned(u.more, `${p}.more`),
        };
      }),
      pullRequests: this.field(obj.pullRequests, `${path}.pullRequests`, (v, p) => {
        const prs = object(v, p, ['recent', 'scanned']);
        return {
          recent: array(prs.recent, `${p}.recent`, (item, at) => {
            const pr = object(item, at, ['number', 'subject', 'oid', 'time']);
            return {
              number: unsigned(pr.number, `${at}.number`),
              subject: string(pr.subject, `${at}.subject`),
              oid: this.oid(pr.oid, `${at}.oid`),
              time: signed(pr.time, `${at}.time`),
            };
          }, 5),
          scanned: unsigned(prs.scanned, `${p}.scanned`),
        };
      }),
      web: nullable(obj.web, `${path}.web`, (v, p) => {
        const web = object(v, p, ['host', 'owner', 'name']);
        return {
          host: webPart(web.host, `${p}.host`, true),
          owner: webPart(web.owner, `${p}.owner`, false),
          name: webPart(web.name, `${p}.name`, false),
        };
      }),
    };
  };

  repository = (value: Json, path: string): Repository => {
    const obj = object(value, path, [
      'id', 'parentId', 'relativePath', 'parentCommit', 'pointer', 'checkouts', 'issues',
      ...(typeof value === 'object' && value !== null && 'looseBranches' in value ? ['looseBranches'] : []),
      ...(typeof value === 'object' && value !== null && 'lastFetch' in value ? ['lastFetch'] : []),
    ]);
    return {
      ...(obj.looseBranches === undefined ? {} : { looseBranches: array(obj.looseBranches, `${path}.looseBranches`, (v, p) => {
        const branch = object(v, p, ['name', 'tip', 'merged']);
        return { name: string(branch.name, `${p}.name`, 4096), tip: string(branch.tip, `${p}.tip`, 128), merged: boolean(branch.merged, `${p}.merged`) };
      }, 100) }),
      ...(obj.lastFetch === undefined ? {} : { lastFetch: signed(obj.lastFetch, `${path}.lastFetch`) }),
      id: nonEmpty(obj.id, `${path}.id`),
      parentId: nullable(obj.parentId, `${path}.parentId`, nonEmpty),
      relativePath: relativePath(obj.relativePath, `${path}.relativePath`),
      parentCommit: nullable(obj.parentCommit, `${path}.parentCommit`, this.oid),
      pointer: nullable(obj.pointer, `${path}.pointer`, (v, p) => this.field(v, p, this.pointer)),
      checkouts: array(obj.checkouts, `${path}.checkouts`, this.checkout, 1024),
      issues: array(obj.issues, `${path}.issues`, (v, p) => {
        const issue = object(v, p, ['code', 'message']);
        return { code: oneOf(issue.code, `${p}.code`, ISSUE_CODES), message: string(issue.message, `${p}.message`) };
      }, 1024),
    };
  };

  snapshot = (value: Json, path: string): Snapshot => {
    const obj = object(value, path, [
      'version', 'generation', 'rootId', 'revision', 'resolvedRevision', 'takenAt', 'repositories',
      'localOnly',
      ...(typeof value === 'object' && value !== null && 'partial' in value ? ['partial'] : []),
    ]);
    if (obj.version !== 1) fail(`${path}.version`, 'must be 1');
    if (obj.localOnly !== true) fail(`${path}.localOnly`, 'must be true');
    const snapshot: Snapshot = {
      version: 1,
      generation: unsigned(obj.generation, `${path}.generation`),
      rootId: nonEmpty(obj.rootId, `${path}.rootId`),
      revision: string(obj.revision, `${path}.revision`, 4096),
      resolvedRevision: this.oid(obj.resolvedRevision, `${path}.resolvedRevision`),
      takenAt: string(obj.takenAt, `${path}.takenAt`, 64),
      repositories: array(obj.repositories, `${path}.repositories`, this.repository, 4096),
      localOnly: true,
      ...(obj.partial === undefined ? {} : { partial: boolean(obj.partial, `${path}.partial`) }),
    };
    checkSnapshotGraph(snapshot, path);
    return snapshot;
  };

  history = (value: Json, path: string): History => {
    const obj = object(value, path, [
      'version', 'generation', 'repoId', 'checkoutId', 'mode', 'commits', 'pointerOid', 'checkoutOid',
      'boundary', 'frontier', 'continuation',
    ]);
    if (obj.version !== 1) fail(`${path}.version`, 'must be 1');
    return {
      version: 1,
      generation: unsigned(obj.generation, `${path}.generation`),
      repoId: nonEmpty(obj.repoId, `${path}.repoId`),
      checkoutId: nonEmpty(obj.checkoutId, `${path}.checkoutId`),
      mode: oneOf(obj.mode, `${path}.mode`, ['recent', 'pointer'] as const),
      commits: array(obj.commits, `${path}.commits`, this.commit),
      pointerOid: nullable(obj.pointerOid, `${path}.pointerOid`, this.oid),
      checkoutOid: nullable(obj.checkoutOid, `${path}.checkoutOid`, this.oid),
      boundary: oneOf(obj.boundary, `${path}.boundary`, ['complete', 'scanLimit', 'shallow', 'missingObject'] as const),
      frontier: array(obj.frontier, `${path}.frontier`, this.oid),
      continuation: nullable(obj.continuation, `${path}.continuation`, (v, p) => nonEmpty(v, p)),
    };
  };

  registration = (value: Json, path: string): RootRegistration => {
    const obj = object(value, path, ['rootId', 'hashFormats', 'capabilities']);
    const hashFormats = array(obj.hashFormats, `${path}.hashFormats`, (v, p) => oneOf(v, p, ['sha1', 'sha256'] as const), 2);
    if (hashFormats.length === 0) fail(`${path}.hashFormats`, 'must not be empty');
    return {
      rootId: nonEmpty(obj.rootId, `${path}.rootId`),
      hashFormats,
      capabilities: array(obj.capabilities, `${path}.capabilities`,
        (v, p) => oneOf(v, p, ['snapshot', 'history', 'worktrees', 'commitDetails', 'fileContent', 'workingChanges'] as const), 6),
    };
  };
}

/** Cross-references the Rust validator also enforces. */
function checkSnapshotGraph(snapshot: Snapshot, path: string): void {
  const byId = new Map<string, Repository>();
  const paths = new Set<string>();
  const checkoutIds = new Set<string>();
  snapshot.repositories.forEach((repo, i) => {
    if (byId.has(repo.id)) fail(`${path}.repositories[${i}].id`, 'duplicate repository ID');
    if (paths.has(repo.relativePath)) fail(`${path}.repositories[${i}].relativePath`, 'duplicate occurrence path');
    byId.set(repo.id, repo);
    paths.add(repo.relativePath);
  });
  const roots = snapshot.repositories.filter((r) => r.parentId === null);
  if (roots.length !== 1) fail(`${path}.repositories`, 'must contain exactly one parentless root');
  snapshot.repositories.forEach((repo, i) => {
    const at = `${path}.repositories[${i}]`;
    if (repo.parentId === null) {
      if (repo.relativePath !== '.') fail(`${at}.relativePath`, "the root path must be '.'");
      if (repo.pointer !== null) fail(`${at}.pointer`, 'the root pointer must be null');
    } else {
      const parent = byId.get(repo.parentId);
      if (!parent) fail(`${at}.parentId`, 'must refer to an existing repository');
      if (repo.relativePath === '.') fail(`${at}.relativePath`, "only the root may use '.'");
      if (parent.relativePath !== '.' && !repo.relativePath.startsWith(`${parent.relativePath}/`)) {
        fail(`${at}.relativePath`, "must be a descendant of the parent's path");
      }
    }
    repo.checkouts.forEach((checkout, j) => {
      if (checkout.repoId !== repo.id) fail(`${at}.checkouts[${j}].repoId`, 'must match its repository');
      if (checkoutIds.has(checkout.id)) fail(`${at}.checkouts[${j}].id`, 'duplicate checkout ID');
      checkoutIds.add(checkout.id);
    });
  });
}

const OPS = ['registerRoot', 'releaseRoot', 'snapshot', 'history', 'commitDetails', 'fileContent', 'workingChanges'] as const;

export function decodeResponse(json: string, options: DecodeOptions): NativeResponse {
  if (json.length > MAX_RESPONSE_CHARS) fail('response', 'is too large');
  let value: Json;
  try {
    value = JSON.parse(json);
  } catch (error) {
    fail('response', `is not valid JSON: ${(error as Error).message}`);
  }
  if (typeof value !== 'object' || value === null) fail('response', 'must be an object');
  const ok = (value as Obj).ok;
  if (typeof ok !== 'boolean') fail('response.ok', 'must be a boolean');
  const d = new Decoder(options);
  if (!ok) {
    const obj = object(value, 'response', ['version', 'requestId', 'generation', 'ok', 'error']);
    if (obj.version !== 1) fail('response.version', 'must be 1');
    const error = object(obj.error, 'response.error', ['code', 'message']);
    return {
      version: 1,
      requestId: nonEmpty(obj.requestId, 'response.requestId'),
      generation: unsigned(obj.generation, 'response.generation'),
      ok: false,
      error: { code: oneOf(error.code, 'response.error.code', ISSUE_CODES), message: string(error.message, 'response.error.message') },
    };
  }
  const obj = object(value, 'response', ['version', 'requestId', 'generation', 'ok', 'op', 'data']);
  if (obj.version !== 1) fail('response.version', 'must be 1');
  const head = {
    version: 1 as const,
    requestId: nonEmpty(obj.requestId, 'response.requestId'),
    generation: unsigned(obj.generation, 'response.generation'),
    ok: true as const,
  };
  const op = oneOf(obj.op, 'response.op', OPS);
  switch (op) {
    case 'registerRoot': return { ...head, op, data: d.registration(obj.data, 'response.data') };
    case 'releaseRoot':
      if (obj.data !== null) fail('response.data', 'must be null');
      return { ...head, op, data: null };
    case 'snapshot': return { ...head, op, data: d.snapshot(obj.data, 'response.data') };
    case 'history': return { ...head, op, data: d.history(obj.data, 'response.data') };
    case 'commitDetails': return { ...head, op, data: d.details(obj.data, 'response.data') };
    case 'fileContent': return { ...head, op, data: d.content(obj.data, 'response.data') };
    case 'workingChanges': return { ...head, op, data: d.working(obj.data, 'response.data') };
  }
}
