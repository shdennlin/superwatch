/** The details panel opened under a selected commit: metadata and the full message on
 * the left, the files changed against the first parent on the right as a tree with
 * added/removed line counts. Read-only: files are text, not diff or open actions. */
import type { Commit, FileChange, Signature, WorkingFile } from '../src/backend/contracts';
import type { DetailsMessageEntry, WorkingMessageEntry } from '../src/protocol';
import { button, CHANGES_PATH, element, text } from './dom';
import { pullRequestNumber } from '../src/pulls';
import { collapsedDirs, fileView, markReviewed, reviewed, reviewing, setCollapsed, setFileView, toggleDir, toggleReview, type FileView } from './details-state';

const SVG = 'http://www.w3.org/2000/svg';
const ICON_PATHS = {
  folder: 'M1.5 3h4.3l1.4 1.5h7.3v8.5H1.5V3Z',
  file: 'M3 1.5h6.2L13 5.3v9.2H3V1.5Zm6 .9V6h3.6',
};

/** Toolbar icons (stroked 16 px glyphs, drawn for Superwatch). */
const TOOL_PATHS: Record<string, string> = {
  close: 'M4 4l8 8M12 4l-8 8',
  review: 'M2 8s2.2-4 6-4 6 4 6 4-2.2 4-6 4-6-4-6-4Zm6-1.6a1.6 1.6 0 1 0 0 3.2 1.6 1.6 0 0 0 0-3.2',
  list: 'M5 4h9M5 8h9M5 12h9M2 4h.5M2 8h.5M2 12h.5',
  tree: 'M2 3h7M5 6.5h8M5 10h8M8 13.5h6M3.5 3v7M3.5 6.5H5M3.5 10H5',
  collapse: 'M3 3h10v10H3zM5.5 8h5',
  expand: 'M3 3h10v10H3zM5.5 8h5M8 5.5v5',
  changes: CHANGES_PATH,
};

function toolButton(name: string, label: string, onClick: () => void, pressed?: boolean): HTMLButtonElement {
  const node = button('', label, onClick, 'icon-button detail-tool');
  node.title = label;
  if (pressed !== undefined) node.setAttribute('aria-pressed', String(pressed));
  const glyph = document.createElementNS(SVG, 'svg');
  glyph.setAttribute('viewBox', '0 0 16 16');
  glyph.setAttribute('width', '16');
  glyph.setAttribute('height', '16');
  glyph.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(SVG, 'path');
  path.setAttribute('d', TOOL_PATHS[name]);
  path.setAttribute('fill', 'none');
  path.setAttribute('stroke', 'currentColor');
  path.setAttribute('stroke-width', '1.3');
  path.setAttribute('stroke-linecap', 'round');
  glyph.append(path);
  node.append(glyph);
  return node;
}

function icon(kind: keyof typeof ICON_PATHS): Node {
  const svg = document.createElementNS(SVG, 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('width', '14');
  svg.setAttribute('height', '14');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('class', `tree-icon ${kind}`);
  const path = document.createElementNS(SVG, 'path');
  path.setAttribute('d', ICON_PATHS[kind]);
  svg.append(path);
  return svg;
}

function signature(value: Signature): string {
  const sign = value.offset < 0 ? '-' : '+';
  const minutes = Math.abs(value.offset) / 60;
  const zone = `${sign}${String(Math.floor(minutes / 60)).padStart(2, '0')}${String(minutes % 60).padStart(2, '0')}`;
  return `${new Date(value.time * 1000).toLocaleString()} (${zone})`;
}

function person(value: Signature): Node[] {
  return [text('span', value.name), text('span', ` <${value.email}>`, 'muted')];
}

type Dir<T extends { path: string } = FileChange> = { name: string; dirs: Map<string, Dir<T>>; files: T[] };

function tree<T extends { path: string }>(files: readonly T[]): Dir<T> {
  const root: Dir<T> = { name: '', dirs: new Map(), files: [] };
  for (const file of files) {
    const parts = file.path.split('/');
    let dir = root;
    for (const part of parts.slice(0, -1)) {
      let next = dir.dirs.get(part);
      if (!next) dir.dirs.set(part, next = { name: part, dirs: new Map(), files: [] });
      dir = next;
    }
    dir.files.push(file);
  }
  return root;
}

/** Join single-child directory chains: `fixtures / tool_bindings`. */
function compact<T extends { path: string }>(dir: Dir<T>): Dir<T> {
  let current = dir;
  const names = [dir.name];
  while (current.files.length === 0 && current.dirs.size === 1) {
    current = [...current.dirs.values()][0];
    names.push(current.name);
  }
  return { ...current, name: names.filter(Boolean).join(' / ') };
}

const CHANGE: Record<FileChange['change'], [string, string]> = {
  added: ['A', 'Added'], modified: ['M', 'Modified'], deleted: ['D', 'Deleted'],
};

function fileRow(file: FileChange, open: (path: string) => void, view: Look, fullPath = false): HTMLElement {
  const name = fullPath ? file.path : file.path.slice(file.path.lastIndexOf('/') + 1);
  const [letter, word] = CHANGE[file.change];
  const kind = text('span', letter, `change ${file.change}`);
  kind.title = word;
  const parts: Node[] = [icon('file'), text('span', name, `file-name ${file.change}`), kind];
  if (file.entry === 'submodule') parts.push(text('span', 'submodule', 'muted'));
  else if (file.binary) parts.push(text('span', 'binary', 'muted'));
  else if (file.additions !== null && file.deletions !== null) {
    parts.push(element('span', 'stat', [
      text('span', '('), text('span', `+${file.additions}`, 'added'), text('span', ' | '),
      text('span', `-${file.deletions}`, 'deleted'), text('span', ')'),
    ]));
  } else parts.push(text('span', 'not counted', 'muted'));
  if (file.entry === 'link') parts.push(text('span', 'symlink', 'muted'));
  const pending = view.reviewing && !view.reviewed.has(file.path);
  const action = element('button', `file-open${pending ? ' unreviewed' : ''}`, parts);
  action.type = 'button';
  action.setAttribute('aria-label', `Open diff of ${file.path}${pending ? ' (not reviewed yet)' : ''}`);
  action.title = `${word}: ${file.path}. Open the diff`;
  action.addEventListener('click', () => open(file.path));
  return element('li', 'file', [action]);
}

/** How the file list looks: folders collapsed, and the review in progress. */
type Look = { collapsed: ReadonlySet<string>; toggle(dir: string): void; reviewing: boolean; reviewed: ReadonlySet<string> };

/** Every folder path a tree shows (as keys for collapse all). */
function dirPaths(files: readonly { path: string }[]): string[] {
  const out = new Set<string>();
  for (const f of files) {
    const parts = f.path.split('/');
    for (let i = 1; i < parts.length; i++) out.add(parts.slice(0, i).join('/'));
  }
  return [...out];
}

function renderDir<T extends { path: string }>(dir: Dir<T>, row: (file: T) => HTMLElement, look: Look, prefix = ''): HTMLElement {
  const list = element('ul', 'tree');
  for (const child of [...dir.dirs.values()].sort((a, b) => a.name.localeCompare(b.name))) {
    const shown = compact(child);
    const key = [prefix, shown.name.split(' / ').join('/')].filter(Boolean).join('/');
    const closed = look.collapsed.has(key);
    const line = element('button', 'dir-line', [text('span', closed ? '▸' : '▾', 'twisty'), icon('folder'), text('span', shown.name, 'dir-name')]);
    line.type = 'button';
    line.setAttribute('aria-expanded', String(!closed));
    line.setAttribute('aria-label', `${closed ? 'Expand' : 'Collapse'} folder ${key}`);
    line.addEventListener('click', () => look.toggle(key));
    list.append(element('li', 'dir', [line, closed ? null : renderDir(shown, row, look, key)]));
  }
  for (const file of dir.files) list.append(row(file));
  return list;
}

function filesSection(entry: DetailsMessageEntry, open: (path: string) => void, look: Look, view: FileView): HTMLElement {
  const section = element('div', 'files');
  section.setAttribute('aria-label', 'Changed files');
  section.setAttribute('role', 'group');
  if (entry.state === 'pending') section.append(text('p', 'Reading changed files…', 'muted'));
  else if (entry.state === 'error' || !entry.details) {
    const alert = text('p', `Changed files unavailable: ${entry.error?.message ?? 'unknown error'}`, 'error');
    alert.setAttribute('role', 'alert');
    section.append(alert);
  } else {
    const d = entry.details;
    const added = d.files.reduce((n, f) => n + (f.additions ?? 0), 0);
    const removed = d.files.reduce((n, f) => n + (f.deletions ?? 0), 0);
    const compared = d.comparedTo ? `against first parent ${d.comparedTo.slice(0, 8)}` : 'root commit';
    section.append(element('p', 'files-summary', [
      text('span', `${d.files.length}${d.filesTruncated ? '+' : ''} file${d.files.length === 1 ? '' : 's'} `),
      text('span', `+${added}`, 'added'), text('span', ' '), text('span', `-${removed}`, 'deleted'),
      text('span', ` · ${compared}`, 'muted'),
    ]));
    if (d.files.length === 0) section.append(text('p', 'No file changes against the first parent.', 'muted'));
    else if (view === 'list') {
      const list = element('ul', 'tree flat');
      for (const file of [...d.files].sort((a, b) => a.path.localeCompare(b.path))) list.append(fileRow(file, open, look, true));
      section.append(list);
    } else section.append(renderDir(tree(d.files), (file) => fileRow(file, open, look), look));
    if (look.reviewing) {
      const left = d.files.filter((f) => !look.reviewed.has(f.path)).length;
      const note = text('p', left ? `Code review: ${left} of ${d.files.length} files left (bold)` : `Code review: all ${d.files.length} files viewed ✓`, 'review-note');
      note.setAttribute('role', 'status');
      section.prepend(note);
    }
    if (d.filesTruncated) section.append(text('p', 'Only the first 1000 changed files are listed.', 'muted'));
  }
  return section;
}

export interface PanelActions {
  close(): void;
  /** Select a parent commit; `null` when it is not in the loaded history. */
  openParent(oid: string): void;
  isLoaded(oid: string): boolean;
  /** Open the diff of one changed file. */
  openFile(path: string): void;
  /** Open a pull request in the browser; absent without a hosted remote. */
  openPullRequest?(number: number): void;
  /** The commit's lane class (its colour in the graph), for the title. */
  lane?: string;
  /** The full ID of a loaded commit an abbreviated hash names, or null. */
  resolveHash?(prefix: string): string | null;
  /** Open every changed file in VS Code's multi-file diff. */
  openAllChanges?(): void;
}

const HASH = /\b[0-9a-f]{7,40}\b/g;
const PR = /(^|[\s(])#(\d{1,15})\b/g;

/** Message text with links: a hash naming a loaded commit jumps to it; #N opens the pull
 * request when the repository has a hosted remote. Everything else stays text. */
function linkified(body: string, actions: PanelActions): Node[] {
  type Hit = { start: number; end: number; node: () => Node };
  const hits: Hit[] = [];
  for (const m of body.matchAll(HASH)) {
    const oid = actions.resolveHash?.(m[0]);
    if (oid) hits.push({ start: m.index!, end: m.index! + m[0].length,
      node: () => button(m[0], `Go to commit ${oid}`, () => actions.openParent(oid), 'link hash-link') });
  }
  if (actions.openPullRequest) {
    for (const m of body.matchAll(PR)) {
      const start = m.index! + m[1].length;
      const n = Number(m[2]);
      if (n > 0 && !hits.some((h) => start < h.end && h.start < start + m[2].length + 1)) {
        hits.push({ start, end: start + 1 + m[2].length, node: () => button(`#${n}`, `Open pull request #${n}`, () => actions.openPullRequest!(n), 'link pr-ref') });
      }
    }
  }
  hits.sort((a, b) => a.start - b.start);
  const out: Node[] = [];
  let at = 0;
  for (const hit of hits) {
    if (hit.start < at) continue;
    if (hit.start > at) out.push(document.createTextNode(body.slice(at, hit.start)));
    out.push(hit.node());
    at = hit.end;
  }
  if (at < body.length) out.push(document.createTextNode(body.slice(at)));
  return out;
}

/** The message: its title (first line) set apart in the commit's lane colour, then the
 * body with links. */
function messageNodes(message: string, actions: PanelActions): HTMLElement {
  const [title, ...rest] = message.split('\n');
  const body = rest.join('\n').replace(/^\n+/, '').replace(/\s+$/, '');
  const titleNode = element('div', `message-title ${actions.lane ?? ''}`.trim(), linkified(title, actions));
  const parts: HTMLElement[] = [titleNode];
  if (body) parts.push(element('pre', 'message', linkified(body, actions)));
  return element('div', 'message-block', parts);
}

/** One `Label: value` line, as in a commit header. */
function line(label: string, value: Node[]): HTMLElement {
  return element('div', 'meta-line', [text('span', `${label}:`, 'meta-label'), text('span', ' '), ...value]);
}

export function renderCommitPanel(commit: Commit, entry: DetailsMessageEntry | null, actions: PanelActions): HTMLElement {
  const details = entry?.state === 'ready' ? entry.details : null;
  const parents: Node[] = [];
  commit.parents.forEach((parent, index) => {
    if (index > 0) parents.push(text('span', ', '));
    const loaded = actions.isLoaded(parent);
    const link = button(parent, `Go to parent ${parent}`, () => actions.openParent(parent), 'link parent');
    link.disabled = !loaded;
    if (!loaded) link.title = 'Not in the loaded history; use Load more to reach it';
    parents.push(link);
  });
  const pr = actions.openPullRequest ? pullRequestNumber(commit.subject) : null;
  const meta = element('div', 'commit-details', [
    line('Commit', [text('span', commit.oid, 'oid')]),
    pr !== null && actions.openPullRequest
      ? line('Pull request', [button(`#${pr}`, `Open pull request #${pr}`, () => actions.openPullRequest!(pr), 'link pull-request')])
      : null,
    line('Parents', parents.length ? parents : [text('span', 'none (root commit)', 'muted')]),
    line('Author', details ? person(details.author) : [text('span', commit.author)]),
  ]);
  if (details) {
    meta.append(line('Committer', person(details.committer)));
    meta.append(line('Date', [text('span', signature(details.author))]));
  } else meta.append(line('Date', [text('span', new Date(commit.authorTime * 1000).toLocaleString())]));
  const message = messageNodes(details?.message ?? commit.subject, actions);
  const left = element('div', 'meta', [meta, message]);
  const oid = commit.oid;
  const view = fileView();
  const isReviewing = reviewing(oid);
  const look: Look = { collapsed: collapsedDirs(oid), toggle: (dir) => toggleDir(oid, dir), reviewing: isReviewing, reviewed: reviewed(oid) };
  const open = (path: string) => { markReviewed(oid, path); actions.openFile(path); };
  const right = entry ? filesSection(entry, open, look, view) : element('div', 'files', [text('p', 'Reading changed files…', 'muted')]);
  const files = details?.files ?? [];
  const tools = element('div', 'detail-tools', [
    toolButton('close', 'Close commit details', actions.close),
    toolButton('review', isReviewing ? 'End code review' : 'Start code review (files not yet viewed are bold)', () => toggleReview(oid), isReviewing),
    toolButton('list', 'File list view', () => setFileView('list'), view === 'list'),
    toolButton('tree', 'File tree view', () => setFileView('tree'), view === 'tree'),
    toolButton('collapse', 'Collapse all folders', () => setCollapsed(oid, dirPaths(files))),
    toolButton('expand', 'Expand all folders', () => setCollapsed(oid, [])),
    ...(actions.openAllChanges && commit.parents.length ? [toolButton('changes', 'Open all changes (multi-file diff)', actions.openAllChanges)] : []),
  ]);
  tools.setAttribute('role', 'toolbar');
  tools.setAttribute('aria-orientation', 'vertical');
  tools.setAttribute('aria-label', 'Commit details tools');
  // Folder controls only mean something in the tree.
  for (const b of tools.querySelectorAll<HTMLButtonElement>('button')) {
    if (/folders$/.test(b.getAttribute('aria-label') ?? '') && view === 'list') b.disabled = true;
  }
  const region = element('section', 'commit-panel', [left, right, tools]);
  region.setAttribute('role', 'region');
  region.setAttribute('aria-label', 'Selected commit');
  // What it shows: its scroll is kept only while it shows the same commit.
  region.dataset.scrollKey = commit.oid;
  return region;
}

// ---- uncommitted changes -----------------------------------------------------------

const WORKING: Record<WorkingFile['change'], [string, string]> = {
  added: ['A', 'Added'], modified: ['M', 'Modified'], deleted: ['D', 'Deleted'],
  untracked: ['U', 'Untracked'], conflicted: ['C', 'Conflicted'],
};

/** Where a change sits: in the index, in the working tree, or both. */
function stage(file: WorkingFile): string {
  if (file.change === 'untracked') return 'untracked';
  return file.staged && file.unstaged ? 'staged and unstaged' : file.staged ? 'staged' : 'unstaged';
}

function workingRow(file: WorkingFile, open: (path: string) => void, fullPath: boolean): HTMLElement {
  const dir = file.path.endsWith('/');
  const bare = dir ? file.path.slice(0, -1) : file.path;
  const name = fullPath ? file.path : `${bare.slice(bare.lastIndexOf('/') + 1)}${dir ? '/' : ''}`;
  const [letter, word] = WORKING[file.change];
  const kind = text('span', letter, `change ${file.change}`);
  kind.title = word;
  const where = stage(file);
  const submodule = file.entry === 'submodule';
  const parts: Node[] = [icon(dir ? 'folder' : 'file'), text('span', name, `file-name ${file.change}`), kind,
    ...(submodule ? [text('span', 'submodule', 'muted')] : []),
    text('span', where, `muted stage${file.staged ? ' staged' : ''}`)];
  const action = element('button', 'file-open', parts);
  action.type = 'button';
  action.dataset.focusKey = `working-file:${file.path}`;
  action.setAttribute('aria-label', dir ? `Reveal untracked folder ${file.path}`
    : submodule ? `Open submodule ${file.path} in Superwatch (${where})` : `Open diff of ${file.path} against HEAD (${where})`);
  action.title = dir ? `Untracked folder: ${file.path}. Reveal in the Explorer`
    : submodule ? `Submodule moved (${where}): ${file.path}. Open its page to see where`
      : `${word} (${where}): ${file.path}. Open the diff against HEAD`;
  action.addEventListener('click', () => open(file.path));
  return element('li', 'file', [action]);
}

export interface WorkingActions {
  close(): void;
  openFile(path: string): void;
  openAll(): void;
}

/** The panel under the Uncommitted Changes row: the changed files of the working tree
 * against HEAD, in the same list/tree views as a commit's files. */
export function renderWorkingPanel(entry: WorkingMessageEntry | null, key: string, actions: WorkingActions): HTMLElement {
  const changes = entry?.state === 'ready' ? entry.changes : null;
  const files = changes?.files ?? [];
  const view = fileView();
  const look: Look = { collapsed: collapsedDirs(key), toggle: (dir) => toggleDir(key, dir), reviewing: false, reviewed: new Set() };
  const section = element('div', 'files');
  section.setAttribute('aria-label', 'Uncommitted files');
  section.setAttribute('role', 'group');
  if (!entry || entry.state === 'pending') section.append(text('p', 'Reading uncommitted changes…', 'muted'));
  else if (entry.state === 'error' || !changes) {
    const alert = text('p', `Uncommitted changes unavailable: ${entry.error?.message ?? 'unknown error'}`, 'error');
    alert.setAttribute('role', 'alert');
    section.append(alert);
  } else {
    const staged = files.filter((f) => f.staged).length;
    section.append(element('p', 'files-summary', [
      text('span', `${files.length}${changes.truncated ? '+' : ''} file${files.length === 1 ? '' : 's'}`),
      text('span', ` · ${staged} staged · against HEAD${changes.head ? ` ${changes.head.slice(0, 8)}` : ' (no commits yet)'}`, 'muted'),
    ]));
    const row = (file: WorkingFile) => workingRow(file, actions.openFile, view === 'list');
    if (!files.length) section.append(text('p', 'The working tree is clean.', 'muted'));
    else if (view === 'list') {
      const list = element('ul', 'tree flat');
      for (const file of [...files].sort((a, b) => a.path.localeCompare(b.path))) list.append(row(file));
      section.append(list);
    } else {
      // An untracked folder (`dir/`) is a leaf, not a directory to open: its slash is
      // swapped for a look-alike while the tree is built, and back for the row.
      section.append(renderDir(tree(files.map((f) => (f.path.endsWith('/') ? { ...f, path: f.path.slice(0, -1) + '\u2215' } : f))),
        (file) => row(file.path.endsWith('\u2215') ? { ...file, path: file.path.slice(0, -1) + '/' } : file), look));
    }
    if (changes.truncated) section.append(text('p', 'Only the first 5000 changed paths are listed.', 'muted'));
  }
  const left = element('div', 'meta', [
    element('div', 'commit-details', [text('div', 'Uncommitted Changes', 'message-title working-title')]),
    text('p', 'Changes in the working tree and the index, against HEAD. Superwatch only reads them: commit, stash or discard from Source Control.', 'muted'),
  ]);
  const tools = element('div', 'detail-tools', [
    toolButton('close', 'Close uncommitted changes', actions.close),
    toolButton('list', 'File list view', () => setFileView('list'), view === 'list'),
    toolButton('tree', 'File tree view', () => setFileView('tree'), view === 'tree'),
    toolButton('collapse', 'Collapse all folders', () => setCollapsed(key, dirPaths(files.filter((f) => !f.path.endsWith('/'))))),
    toolButton('expand', 'Expand all folders', () => setCollapsed(key, [])),
    ...(files.some((f) => !f.path.endsWith('/')) ? [toolButton('changes', 'Open all uncommitted changes (multi-file diff)', actions.openAll)] : []),
  ]);
  tools.setAttribute('role', 'toolbar');
  tools.setAttribute('aria-orientation', 'vertical');
  tools.setAttribute('aria-label', 'Uncommitted changes tools');
  for (const b of tools.querySelectorAll<HTMLButtonElement>('button')) {
    if (/folders$/.test(b.getAttribute('aria-label') ?? '') && view === 'list') b.disabled = true;
  }
  const region = element('section', 'commit-panel working-panel', [left, section, tools]);
  region.setAttribute('role', 'region');
  region.setAttribute('aria-label', 'Uncommitted changes');
  region.dataset.scrollKey = `working:${key}`;
  return region;
}
