import * as vscode from 'vscode';
import { BackendClient } from './backend/client';
import type { Checkout, CommitDetails, Repository } from './backend/contracts';
import { loadNative } from './backend/loader';
import type { DetailsMessageEntry, WorkingMessageEntry } from './protocol';
import { baseChoices, checkoutOfBranch } from './compare-base';
import { branchGroups, branchKind } from './branches';
import { ticketSetting } from './features';
import { localBranchNames, planBranchDelete, planWorktreeDelete } from './checkoutdelete';
import { PULL_REQUESTS_EXTENSION, pullRequestEditorLink, pullRequestUrl, repositoryLink } from './pulls';
import { hostMemoryLine, MEMORY_INTERVAL_MS, pageMemoryLine, Trace } from './trace';
import * as nodePath from 'node:path';
import { insideDir, OUTSIDE_ROOT, workingPlan, type Side } from './working';
import { gitServes, sideUriFor, type DiffEntry } from './gitdiff';
import { gitHasRepository, gitRepository, gitSides, type GitRepository } from './gitext';
import { branchNames, repositoryChoices } from './repopick';
import { fontSizeSetting } from './appearance';
import { getRest, postGraphql, PullRequestWatcher, runLink, runsLink, type GitHubView } from './github';
import { decodeSide, diffTitle, DIFF_SCHEME, documentText, encodeSide, type DiffSide } from './diff';
import { Controller, NativeFailure, type ViewState } from './controller';
import type { BrowserAction, MessageContext } from './messages';
import { HIDEABLE_COLUMNS, WALL_LOAD_ROWS, type PageAction, type PagesView } from './pages/model';
import { DashboardPanel } from './panel';
import type { HistoryEntry, HistoryKey } from './snapshot';
import { DEFAULT_POLICY, RepositorySettings, validateRef } from './settings';
import { randomUUID } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { ViewStorage } from './pages/storage';
import { sourceItems } from './pages/editor';
import {
  applyImport, exportDocument, MAX_IMPORT_BYTES, parseImport, previewImport, selectorKey, TransferError,
} from './pages/transfer';
import type { Selector } from './pages/model';
import { memberItems, membersFor, pageFlow, validateGroupName, type EditorUI } from './pages/editor';
import { selectorLabel, selectorName, groupsFromSetting, resolveGroup } from './pages/groups';

const ROOT_KEY = 'superwatch.root';

interface Session {
  panel: DashboardPanel;
  /** Absent until the workspace is trusted and the native addon is loaded. */
  controller?: Controller;
  /** Open pull requests from GitHub; idle unless `superwatch.github.pullRequests` is on. */
  github?: PullRequestWatcher;
}

const GITHUB_SETTING = 'github.pullRequests';

/** While the trace is on: one line for this process (the engine runs in it), and ask
 * the page for its heap (logged when it answers; a hidden page answers on return). */
function sampleMemory(): void {
  if (!vscode.workspace.getConfiguration('superwatch').get<boolean>('trace')) return;
  trace.log('memory', hostMemoryLine(process.memoryUsage()));
  session?.panel.send({ version: 1, type: 'requestMemory' });
}

/** `superwatch.fontSize`, checked (null: follow VS Code's UI font size). */
function configuredFontSize(): number | null {
  return fontSizeSetting(vscode.workspace.getConfiguration('superwatch').get('fontSize'));
}

let traceChannel: vscode.OutputChannel | undefined;
/** The opt-in trace; its channel is made the first time something is logged. */
const trace = new Trace(
  () => vscode.workspace.getConfiguration('superwatch').get<boolean>('trace') === true,
  () => (traceChannel ??= vscode.window.createOutputChannel('Superwatch Trace')),
);
const githubEnabled = () => vscode.workspace.getConfiguration('superwatch').get<boolean>(GITHUB_SETTING) === true;

/** A token from VS Code's GitHub sign-in. Silent unless the user asked to sign in. */
async function githubToken(interactive: boolean): Promise<string | null> {
  const session = await vscode.authentication.getSession('github', ['repo'],
    interactive ? { createIfNone: true } : { silent: true });
  return session?.accessToken ?? null;
}

/** Read-only inspection surface returned from `activate`, used by extension tests. */
export interface SuperwatchApi {
  panelsCreated(): number;
  sessionOpen(): boolean;
  enginesCreated(): number;
  enginesDisposed(): number;
  nativeLoads(): number;
  rejectedMessages(): number;
  acceptedMessages(): number;
  historyMessages(): number;
  activePage(): string | undefined;
  /** Present only in Test extension mode. */
  testing?: {
    applyPage(action: PageAction): void;
    history(key: HistoryKey): HistoryEntry | undefined;
    pages(): PagesView | undefined;
    counters(): { snapshotReads: number; historyRequests: number; panelVisible: boolean; focusLog: string[] } | undefined;
    /** Open a changed file's diff as a click in the details panel would. */
    openFileDiff(repoId: string, checkoutId: string, oid: string, path: string): Promise<boolean>;
    /** The browser URL `openPullRequest` would open, or `null`. */
    pullRequestLink(repoId: string, checkoutId: string, number: number): string | null;
    /** Take over a panel as the serializer does after a reload. */
    restorePanel(panel: vscode.WebviewPanel): Promise<void>;
    /** The open panel keeps its page while hidden; restored panels replaced for lacking it. */
    panelRetains(): boolean | null;
    /** Take a memory sample now (the 30 s timer's work). */
    sampleMemory(): void;
    panelsReplaced(): number;
    closePanel(): void;
    /** Open a commit's changes as the page's Open all changes would. */
    openAllChanges(repoId: string, checkoutId: string, oid: string): Promise<boolean>;
    /** The panel's tab icon (light and dark paths). */
    panelIcon(): { light: string; dark: string } | null;
    /** Deliver a raw page message through the panel's validation, as the page would. */
    postFromPage(message: unknown): void;
    /** Requests sent to GitHub, and the current pull request view. */
    githubRequests(): number;
    github(): GitHubView | null;
    /** Ask for one commit's details as a row selection would; the latest result is kept. */
    requestDetails(repoId: string, checkoutId: string, oid: string): void;
    details(): DetailsMessageEntry | null;
    /** The last uncommitted-changes read shown on the page. */
    working(): WorkingMessageEntry | null;
    /** The trace's recent lines (only written while superwatch.trace is on). */
    traceLines(): string[];
  };
  state(): ViewState | undefined;
  focused(): boolean;
  /** Resolves when a rendered state matches (test synchronisation only). */
  waitForState(predicate: (state: ViewState) => boolean, timeoutMs?: number): Promise<ViewState>;
}

let session: Session | undefined;
let panelsCreated = 0;
let enginesCreated = 0;
let enginesDisposed = 0;
let nativeLoads = 0;
/** Latest details entry sent to the page (test-mode inspection only). */
let lastDetails: DetailsMessageEntry | null = null;
const listeners = new Set<(state: ViewState) => void>();
const BUILT_IN_PAGES = ['overview', 'all-wall'];

function pathArg(arg: unknown): string | undefined {
  if (arg instanceof vscode.Uri) return arg.fsPath;
  return typeof arg === 'string' && arg.length > 0 ? arg : undefined;
}

async function chooseRoot(): Promise<string | undefined> {
  const folders = vscode.workspace.workspaceFolders ?? [];
  const pick = await vscode.window.showQuickPick(
    [...folders.map((f) => ({ label: f.name, description: f.uri.fsPath, path: f.uri.fsPath })),
      { label: '$(folder-opened) Choose a folder…', description: '', path: '' }],
    { placeHolder: 'Select the superproject to monitor' },
  );
  if (!pick) return undefined;
  if (pick.path) return pick.path;
  const chosen = await vscode.window.showOpenDialog({
    canSelectFiles: false, canSelectFolders: true, canSelectMany: false, openLabel: 'Monitor',
  });
  return chosen?.[0]?.fsPath;
}

function messageContext(controller: Controller | undefined): MessageContext {
  const snapshot = controller?.state.snapshot ?? null;
  return {
    generation: snapshot?.generation ?? -1,
    pages: new Set(controller?.pageOrder ?? BUILT_IN_PAGES),
    customPages: new Set(controller?.customPageIds ?? []),
    checkouts: new Map((snapshot?.repositories ?? []).map((r) => [r.id, new Set(r.checkouts.map((c) => c.id))])),
  };
}

/** Native inputs for the page editor (InputBox / QuickPick). */
const editorUI: EditorUI = {
  inputName: (value, validate) => Promise.resolve(vscode.window.showInputBox({
    title: 'Superwatch page name', value, validateInput: validate,
  })),
  pickLayout: async (initial) => {
    const items = [
      { label: 'Wall', description: 'Several repositories or worktrees as cards', value: 'wall' as const },
      { label: 'Repository', description: 'One repository or worktree in detail', value: 'repository' as const },
    ].sort((a) => (a.value === initial ? -1 : 1));
    return (await vscode.window.showQuickPick(items, { title: 'Page layout' }))?.value;
  },
  pickSources: async (items, many) => {
    const picks = items.map((item) => ({ label: item.label, description: item.description, picked: item.picked, id: item.id }));
    if (many) {
      const chosen = await vscode.window.showQuickPick(picks, { title: 'Repositories and worktrees on this page', canPickMany: true });
      return chosen?.map((c) => c.id);
    }
    const chosen = await vscode.window.showQuickPick(picks, { title: 'Repository or worktree for this page' });
    return chosen ? [chosen.id] : undefined;
  },
  pickSections: async (initial) => {
    const items = (['status', 'graph', 'pointer'] as const).map((key) => ({
      label: key === 'status' ? 'Status' : key === 'graph' ? 'Graph' : 'Pointer', key, picked: initial[key],
    }));
    const chosen = await vscode.window.showQuickPick(items, { title: 'Visible sections', canPickMany: true });
    if (!chosen) return undefined;
    const on = new Set(chosen.map((c) => c.key));
    return { status: on.has('status'), graph: on.has('graph'), pointer: on.has('pointer') };
  },
  error: (message) => void vscode.window.showErrorMessage(message),
};

async function editPage(controller: Controller, pageId: string | null): Promise<void> {
  const snapshot = controller.state.snapshot;
  if (!snapshot) return;
  const existing = pageId ? controller.savedPage(pageId) : undefined;
  if (pageId && !existing) return;
  const draft = await pageFlow(editorUI, snapshot, existing, controller.groups);
  if (!draft) return;
  if (existing) controller.applyPage({ type: 'editPage', pageId: existing.id, changes: draft });
  else controller.applyPage({ type: 'addPage', page: draft, id: `page:${randomUUID()}` });
}

/** New, edit or delete a repository group with native pickers. Settings groups are
 * shown too, and lead to the setting (Superwatch does not write settings files). */
async function editGroups(controller: Controller): Promise<void> {
  const snapshot = controller.state.snapshot;
  if (!snapshot) return;
  const groups = controller.groups;
  type Choice = { label: string; description?: string; detail?: string; value: string };
  const choices: Choice[] = [
    { label: '$(add) New group…', value: 'new' },
    ...groups.map((g): Choice => {
      const count = resolveGroup(snapshot, groups, g.name).members.length;
      return { label: `@${g.name}`, description: `${count} checkout${count === 1 ? '' : 's'}${g.source === 'settings' ? ' · from settings' : ''}`,
        detail: g.members.join(', '), value: `group:${g.name}` };
    }),
  ];
  const choice = await vscode.window.showQuickPick(choices, { title: 'Repository groups', placeHolder: 'Choose a group to edit, or make a new one' });
  if (!choice) return;
  const current = choice.value.startsWith('group:') ? groups.find((g) => `group:${g.name}` === choice.value) : undefined;
  if (current?.source === 'settings') {
    const next = await vscode.window.showQuickPick([
      { label: 'Copy to my groups and edit', value: 'copy' }, { label: 'Open the superwatch.repoGroups setting', value: 'settings' },
    ], { title: `@${current.name} comes from settings` });
    if (next?.value === 'settings') void vscode.commands.executeCommand('workbench.action.openSettings', 'superwatch.repoGroups');
    if (next?.value !== 'copy') return;
  } else if (current) {
    const next = await vscode.window.showQuickPick([
      { label: 'Edit members', value: 'members' }, { label: 'Rename', value: 'rename' }, { label: 'Delete', value: 'delete' },
    ], { title: `@${current.name}` });
    if (!next) return;
    if (next.value === 'delete') {
      const sure = await vscode.window.showWarningMessage(`Delete the group @${current.name}?`,
        { modal: true, detail: 'Only the group is removed. Pages that show it say it is not available.' }, 'Delete');
      if (sure === 'Delete') controller.applyPage({ type: 'deleteGroup', name: current.name });
      return;
    }
    if (next.value === 'rename') {
      const name = await vscode.window.showInputBox({ title: 'Rename group', value: current.name,
        validateInput: (v) => validateGroupName(v, groups, current.name) });
      if (name !== undefined && name.trim() !== current.name) {
        controller.applyPage({ type: 'saveGroup', name: name.trim(), members: current.members, previous: current.name });
      }
      return;
    }
  }
  const name = current ? current.name : await vscode.window.showInputBox({ title: 'New group name', placeHolder: 'service',
    validateInput: (v) => validateGroupName(v, groups) });
  if (!name) return;
  const items = memberItems(snapshot, groups, current);
  const picked = await vscode.window.showQuickPick(items.map((i) => ({ ...i })), {
    title: `Members of @${name.trim()}`, canPickMany: true, placeHolder: 'Repositories, worktrees or other groups' });
  if (!picked) return;
  const members = membersFor(snapshot, picked.map((p) => p.id));
  if (!members.length) {
    void vscode.window.showWarningMessage('A group needs at least one member.');
    return;
  }
  controller.applyPage({ type: 'saveGroup', name: name.trim(), members, previous: current?.source === 'workspace' ? current.name : undefined });
}

const COLUMN_LABELS: Record<(typeof HIDEABLE_COLUMNS)[number], string> = {
  branch: 'Branch', status: 'Status', upstream: 'Upstream', base: 'Base', pointer: 'Pointer', ci: 'CI', openPr: 'Open PR', pr: 'Last PR',
  updated: 'Last update',
};

/** Which Overview (and summary) columns show; Repository always does. */
async function pickColumns(controller: Controller): Promise<void> {
  const hidden = controller.pages?.hiddenColumns ?? [];
  const chosen = await vscode.window.showQuickPick(HIDEABLE_COLUMNS.map((column) => ({
    label: COLUMN_LABELS[column], description: column === 'openPr' || column === 'ci' ? 'with GitHub turned on' : undefined, column, picked: !hidden.includes(column),
  })), { title: 'Columns to show', canPickMany: true });
  if (chosen) controller.applyPage({ type: 'setHiddenColumns', columns: HIDEABLE_COLUMNS.filter((c) => !chosen.some((x) => x.column === c)) });
}

async function renamePage(controller: Controller, pageId: string): Promise<void> {
  const page = controller.savedPage(pageId);
  if (!page) return;
  const name = await vscode.window.showInputBox({ title: 'Rename page', value: page.name,
    validateInput: (value) => (value.trim() ? ([...value.trim()].length > 120 ? 'Use at most 120 characters' : undefined) : 'Enter a page name') });
  if (name !== undefined) controller.applyPage({ type: 'renamePage', pageId, name });
}

async function deletePage(controller: Controller, pageId: string): Promise<void> {
  const page = controller.savedPage(pageId);
  if (!page) return;
  const choice = await vscode.window.showWarningMessage(
    `Delete the page “${page.name}”?`,
    { modal: true, detail: 'Only this page definition is removed. Repositories and other pages are not changed.' },
    'Delete');
  if (choice === 'Delete') controller.applyPage({ type: 'deletePage', pageId });
}

function sideUri(side: DiffSide): vscode.Uri {
  return vscode.Uri.from({ scheme: DIFF_SCHEME, ...encodeSide(side) });
}

/** A diff side of one checkout: `oid` of `path` (`null`: an empty side). */
type SideUris = (oid: string | null, path: string, entry: DiffEntry) => vscode.Uri;

/** The sides of a checkout's diffs: the Git extension's `git:` documents when it has this
 * directory open as a repository and can serve the entry (the editor then has the native
 * Git toolbar, and extensions that track `git:` documents work), else Superwatch's own
 * read-only ones. */
async function sideUrisFor(dir: string | null, repoId: string, checkoutId: string): Promise<SideUris> {
  const git = await gitSides(dir);
  return (oid, path, entry) => sideUriFor(oid, {
    git: git && dir && gitServes(entry) ? (at) => {
      const full = insideDir(dir, path.split('/'), nodePath);
      return full ? git(at, full) : null;
    } : null,
    fallback: (at) => sideUri({ repoId, checkoutId, oid: at, path }),
  });
}

/** A main checkout's directory from the snapshot (a worktree's is only known from its
 * working changes, so it is `null` here and its diffs use Superwatch's own documents). */
function mainCheckoutDir(controller: Controller, repoId: string, checkoutId: string): string | null {
  const repo = controller.state.snapshot?.repositories.find((r) => r.id === repoId);
  const checkout = repo?.checkouts.find((c) => c.id === checkoutId);
  if (!controller.root || !repo || checkout?.kind !== 'main') return null;
  return repo.relativePath === '.' ? controller.root : join(controller.root, ...repo.relativePath.split('/'));
}

/** Open VS Code's diff for one changed file of the commit whose details are shown. Only
 * a path listed in those details is accepted, whatever the page asks for. */
async function openFileDiff(controller: Controller, request: { repoId: string; checkoutId: string; oid: string; path: string }):
  Promise<boolean> {
  const shown = controller.shownDetails?.details;
  if (!shown || shown.oid !== request.oid || shown.repoId !== request.repoId || shown.checkoutId !== request.checkoutId) return false;
  const file = shown.files.find((f) => f.path === request.path);
  if (!file) return false;
  const uris = await sideUrisFor(mainCheckoutDir(controller, shown.repoId, shown.checkoutId), shown.repoId, shown.checkoutId);
  const left = file.change === 'added' ? null : shown.comparedTo;
  const right = file.change === 'deleted' ? null : shown.oid;
  await vscode.commands.executeCommand('vscode.diff', uris(left, file.path, file.entry), uris(right, file.path, file.entry),
    diffTitle(file.path, left, right), { preview: true });
  return true;
}

/** The browser URL of a pull request of a checkout's hosted repository, from the
 * snapshot only (the page supplies just the number); `null` without a hosted remote. */
function pullRequestLink(controller: Controller, request: { repoId: string; checkoutId: string; number: number }): string | null {
  const checkout = controller.state.snapshot?.repositories.find((r) => r.id === request.repoId)
    ?.checkouts.find((c) => c.id === request.checkoutId);
  return checkout?.web ? pullRequestUrl(checkout.web, request.number) : null;
}

/** `superwatch.openLinksIn`: `vscode` opens a pull request in the GitHub Pull Requests extension
 * when it is installed and VS Code has the repository open; anything else (and the default) opens the browser. */
const openLinksInVscode = () => vscode.workspace.getConfiguration('superwatch').get<string>('openLinksIn') === 'vscode';

/** Open a pull request page: in VS Code's GitHub Pull Requests extension when asked for and
 * installed, otherwise in the user's browser. Superwatch itself fetches nothing. */
async function openPullRequest(controller: Controller, request: { repoId: string; checkoutId: string; number: number }):
  Promise<boolean> {
  const link = pullRequestLink(controller, request);
  if (!link) return false;
  if (openLinksInVscode() && vscode.extensions.getExtension(PULL_REQUESTS_EXTENSION)) {
    const repo = controller.state.snapshot?.repositories.find((r) => r.id === request.repoId);
    const checkout = repo?.checkouts.find((c) => c.id === request.checkoutId);
    const editor = checkout?.web ? pullRequestEditorLink(checkout.web, request.number, vscode.env.uriScheme) : null;
    const dir = !controller.root || !repo ? null
      : repo.relativePath === '.' ? controller.root : join(controller.root, ...repo.relativePath.split('/'));
    // Only a repository VS Code has open: for any other the extension may open nothing at all.
    if (editor && await gitHasRepository(dir)
      && await vscode.env.openExternal(vscode.Uri.parse(editor, true))) return true;
  }
  return vscode.env.openExternal(vscode.Uri.parse(link, true));
}

/** Every changed file of one commit in VS Code's multi-file diff editor. Uses the details
 * already shown when they are this commit's; otherwise reads them first (read-only). */
async function openAllChanges(controller: Controller, request: { repoId: string; checkoutId: string; oid: string }): Promise<boolean> {
  const matches = (d: CommitDetails | null | undefined) => d?.oid === request.oid && d.repoId === request.repoId && d.checkoutId === request.checkoutId;
  if (!matches(controller.shownDetails?.details)) await controller.commitDetails(request.repoId, request.checkoutId, request.oid);
  const shown = controller.shownDetails?.details;
  if (!shown || !matches(shown) || !shown.files.length) return false;
  const uris = await sideUrisFor(mainCheckoutDir(controller, shown.repoId, shown.checkoutId), shown.repoId, shown.checkoutId);
  const resources = shown.files.map((file) => {
    const left = file.change === 'added' ? null : shown.comparedTo;
    const right = file.change === 'deleted' ? null : shown.oid;
    return [uris(right ?? left, file.path, file.entry), uris(left, file.path, file.entry), uris(right, file.path, file.entry)];
  });
  const subject = shown.message.split('\n', 1)[0].slice(0, 80);
  await vscode.commands.executeCommand('vscode.changes', `${shown.oid.slice(0, 7)} ${subject}`, resources);
  return true;
}

// ---- working tree and the commit context menu ------------------------------------

/** The checkout's directory on disk, from the root and the root-relative `workdir` the
 * engine reported; `null` for a worktree outside the root. */
function checkoutDir(controller: Controller, workdir: string | null): string | null {
  const root = controller.root;
  if (!root || workdir === null) return null;
  return workdir === '.' ? root : join(root, ...workdir.split('/'));
}

/** A plan's side as a URI: HEAD's version from the engine, an empty side, or the file
 * on disk under the root (the plan's parts are root-relative). */
function planUri(controller: Controller, uris: SideUris, path: string, entry: DiffEntry, side: Side): vscode.Uri {
  if (side.kind === 'disk') {
    const full = insideDir(controller.root!, side.parts, nodePath);
    // Never a file outside the root: the read-only engine side stands in.
    if (full) return vscode.Uri.file(full);
    return uris(null, path, entry);
  }
  return uris(side.kind === 'head' ? side.oid : null, path, entry);
}

/** Open a submodule's own repository page (where its checkout moved is shown there). */
function openSubmodule(controller: Controller, path: string): boolean {
  const repo = controller.state.snapshot?.repositories.find((r) => r.relativePath === path);
  const checkout = repo?.checkouts.find((c) => c.kind === 'main');
  if (!checkout) {
    void vscode.window.showInformationMessage(`The submodule ${path} is not in the current snapshot.`);
    return false;
  }
  controller.applyPage({ type: 'openDetail', checkoutId: checkout.id });
  return true;
}

/** One uncommitted path, as `workingPlan` decides: a diff of HEAD against the file on
 * disk, the Explorer for an untracked folder, a submodule's own page, or a message
 * saying why not. Only paths the host listed are opened. */
async function openWorkingDiff(controller: Controller, request: { repoId: string; checkoutId: string; path: string }): Promise<boolean> {
  const shown = controller.shownWorking;
  const changes = shown?.changes;
  if (!changes || shown.repoId !== request.repoId || shown.checkoutId !== request.checkoutId) return false;
  const file = changes.files.find((f) => f.path === request.path);
  if (!file) return false;
  const plan = workingPlan(changes, file, process.platform);
  switch (plan.kind) {
    case 'unsupported':
      void vscode.window.showInformationMessage(plan.reason);
      return false;
    case 'repository':
      return openSubmodule(controller, plan.path);
    case 'reveal': {
      const full = insideDir(controller.root!, plan.parts, nodePath);
      if (!full) return false;
      await vscode.commands.executeCommand('revealInExplorer', vscode.Uri.file(full));
      return true;
    }
    case 'diff': {
      const uris = await sideUrisFor(checkoutDir(controller, changes.workdir), request.repoId, request.checkoutId);
      await vscode.commands.executeCommand('vscode.diff', planUri(controller, uris, file.path, file.entry, plan.left),
        planUri(controller, uris, file.path, file.entry, plan.right), plan.title, { preview: true });
      return true;
    }
  }
}

/** Submodules left out of a multi-file diff, said once. */
function noteSkippedSubmodules(count: number): void {
  if (count) {
    void vscode.window.showInformationMessage(`${count} submodule change${count === 1 ? ' is' : 's are'} not shown as a file diff; `
      + 'open the submodule in Superwatch to see where it moved.');
  }
}

/** Every uncommitted file in VS Code's multi-file diff (untracked folders and
 * submodules left out). */
async function openWorkingChanges(controller: Controller, request: { repoId: string; checkoutId: string }): Promise<boolean> {
  const changes = await controller.readWorking(request.repoId, request.checkoutId);
  const dir = checkoutDir(controller, changes.workdir);
  if (!dir) {
    void vscode.window.showInformationMessage(OUTSIDE_ROOT);
    return false;
  }
  const uris = await sideUrisFor(dir, request.repoId, request.checkoutId);
  const plans = changes.files.map((file) => ({ file, plan: workingPlan(changes, file, process.platform) }));
  noteSkippedSubmodules(plans.filter(({ plan }) => plan.kind === 'repository').length);
  const resources = plans.flatMap(({ file, plan }) => {
    if (plan.kind !== 'diff') return [];
    const right = planUri(controller, uris, file.path, file.entry, plan.right);
    const left = planUri(controller, uris, file.path, file.entry, plan.left);
    return [[plan.right.kind === 'disk' ? right : left, left, right]];
  });
  if (!resources.length) return false;
  await vscode.commands.executeCommand('vscode.changes', 'Uncommitted Changes', resources);
  return true;
}

/** Delete a linked worktree, and its branch when asked, after a modal confirmation that
 * names what would be lost (uncommitted files, commits not merged into the base). The
 * Git extension does the removal; nothing is removed without the Delete button. */
async function deleteWorktree(controller: Controller, target: MenuTarget, alsoBranch: boolean): Promise<boolean> {
  const repo = controller.state.snapshot?.repositories.find((r) => r.id === target.repoId);
  const checkout = repo?.checkouts.find((c) => c.id === target.checkoutId);
  const main = repo?.checkouts.find((c) => c.kind === 'main');
  if (!repo || !checkout || !main) return false;
  const changes = await controller.readWorking(target.repoId, target.checkoutId);
  const branch = checkout.branch.state === 'exact' ? checkout.branch.value : null;
  const config = vscode.workspace.getConfiguration('superwatch');
  const groups = branchGroups(config.get('integrationBranches'), config.get('mainBranches'));
  const plan = planWorktreeDelete({
    kind: checkout.kind, locked: checkout.locked, dirty: changes.files.length, branch,
    branchKind: branchKind(branch, groups),
    unmerged: checkout.base.state === 'exact' ? checkout.base.value.ahead : null,
    alsoBranch,
  });
  if (!plan.ok) {
    void vscode.window.showInformationMessage(plan.reason);
    return false;
  }
  const dir = checkoutDir(controller, changes.workdir);
  if (!dir) {
    void vscode.window.showInformationMessage(OUTSIDE_ROOT);
    return false;
  }
  const title = alsoBranch && branch
    ? `Delete worktree ${checkout.label} and branch ${branch}?`
    : `Delete worktree ${checkout.label}?`;
  const choice = await vscode.window.showWarningMessage([title, ...plan.warnings].join('\n\n'), { modal: true }, 'Delete');
  if (choice !== 'Delete') return false;
  const repository = await gitRepository(mainCheckoutDir(controller, repo.id, main.id));
  if (!repository) {
    void vscode.window.showInformationMessage('Superwatch could not reach the Git extension for this repository. Open the repository in VS Code first.');
    return false;
  }
  await repository.deleteWorktree(dir, { force: plan.force });
  if (alsoBranch && branch) {
    try {
      await repository.deleteBranch(branch, plan.forceBranch);
    } catch (reason) {
      controller.refresh();
      return showFailure(`The worktree was removed, but branch ${branch} was not deleted: ${reason instanceof Error ? reason.message : String(reason)}`);
    }
  }
  controller.refresh();
  return true;
}

/** Whether a branch's tip is reachable from one of the given bases; `null` when none of them
 * can be read. Read-only: the Git extension's merge-base query. */
async function mergedIntoAny(repository: GitRepository, tip: string, bases: string[]): Promise<boolean | null> {
  let read = false;
  for (const base of bases) {
    try {
      const mergeBase = await repository.getMergeBase(tip, base);
      read = true;
      if (mergeBase === tip) return true;
    } catch {
      // This base is missing in the repository; try the next one.
    }
  }
  return read ? false : null;
}

/** Delete one local branch from the commit's refs, after a modal that names what is lost. */
async function deleteLocalBranch(controller: Controller, target: MenuTarget & { oid: string }): Promise<boolean> {
  const repo = controller.state.snapshot?.repositories.find((r) => r.id === target.repoId);
  const main = repo?.checkouts.find((c) => c.kind === 'main');
  if (!repo || !main) return false;
  const commit = controller.histories.findCommit(target.repoId, target.checkoutId, target.oid);
  const names = localBranchNames(commit?.refs ?? []);
  if (!names.length) {
    void vscode.window.showInformationMessage(`No local branch points at ${target.oid.slice(0, 7)}.`);
    return false;
  }
  const name = names.length === 1 ? names[0]
    : await vscode.window.showQuickPick(names, { title: 'Delete branch', placeHolder: 'Branch to delete' });
  if (!name) return false;
  if (repo.checkouts.find((c) => c.id === target.checkoutId)?.kind === 'clone') {
    void vscode.window.showInformationMessage('This branch belongs to an independent clone; delete it from that folder.');
    return false;
  }
  const config = vscode.workspace.getConfiguration('superwatch');
  const groups = branchGroups(config.get('integrationBranches'), config.get('mainBranches'));
  const checkedOutIn = repo.checkouts.filter((c) => c.kind !== 'clone' && c.branch.state === 'exact' && c.branch.value === name).map((c) => c.label);
  const repository = await gitRepository(mainCheckoutDir(controller, repo.id, main.id));
  if (!repository) {
    void vscode.window.showInformationMessage('Superwatch could not reach the Git extension for this repository. Open the repository in VS Code first.');
    return false;
  }
  const tip = await repository.getBranch(name).then((b) => b.commit ?? null, () => null);
  const merged = tip === null ? null : await mergedIntoAny(repository, tip, [...groups.main, ...groups.integration]);
  const plan = planBranchDelete({ name, kind: branchKind(name, groups), checkedOutIn, merged });
  if (!plan.ok) {
    void vscode.window.showInformationMessage(plan.reason);
    return false;
  }
  const choice = await vscode.window.showWarningMessage([`Delete branch ${name}?`, ...plan.warnings].join('\n\n'), { modal: true }, 'Delete');
  if (choice !== 'Delete') return false;
  await repository.deleteBranch(name, plan.force);
  controller.refresh();
  return true;
}

/** One side of a comparison: a commit, named for the picker (a branch name, or a short hash). */
type CompareSide = { oid: string; label: string };
/** What the user picks as the other side: a commit, or the working tree of the checkout. */
type OtherPick = { kind: 'side'; side: CompareSide } | { kind: 'working' };

const COMMIT_SEARCH_MIN = 2;
const COMMIT_SEARCH_RESULTS = 25;

/** The other side of a comparison, chosen in one quick pick: the commit picked with Select for Compare,
 * branches, the working tree, or any commit found by typing (a hash, a ref, words of its message, or its
 * author). Typed searches ask the Git extension's `log` (grep, author) and `getCommit` (hash or ref). */
async function pickOtherSide(
  repository: GitRepository, title: string, current: string | null, known: readonly string[], integration: readonly string[],
  selected: { oid: string } | null, subject: CompareSide,
): Promise<OtherPick | undefined> {
  type Item = vscode.QuickPickItem & { pick?: { kind: 'selected' | 'working' } | { kind: 'branch'; name: string } | { kind: 'commit'; side: CompareSide } };
  const base: Item[] = [];
  if (selected && selected.oid !== subject.oid) {
    base.push({ label: `$(git-commit) ${selected.oid.slice(0, 7)}`, description: 'selected for compare', pick: { kind: 'selected' } });
  }
  base.push({ label: '$(folder) Working tree', description: 'the files on disk in this checkout', pick: { kind: 'working' } });
  const choices = baseChoices(known, integration, current ?? '');
  if (choices.length) base.push({ label: 'Branches', kind: vscode.QuickPickItemKind.Separator });
  for (const name of choices) {
    base.push({ label: name, description: integration.includes(name) ? 'integration' : undefined, pick: { kind: 'branch', name } });
  }
  const qp = vscode.window.createQuickPick<Item>();
  qp.title = title;
  qp.placeholder = 'Pick the other side, or type a hash, a ref, words of a commit message, or an author';
  qp.matchOnDescription = true;
  qp.items = base;
  let serial = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const search = async (query: string, mine: number) => {
    const found = new Map<string, Item>();
    const add = (c: { hash: string; message: string; authorName?: string; authorDate?: Date }) => {
      if (found.has(c.hash) || c.hash === subject.oid) return;
      const subjectLine = c.message.split('\n', 1)[0] ?? '';
      const date = c.authorDate ? c.authorDate.toISOString().slice(0, 10) : '';
      found.set(c.hash, {
        label: `$(git-commit) ${c.hash.slice(0, 7)} ${subjectLine}`.slice(0, 200),
        description: [c.authorName, date].filter(Boolean).join(' · '),
        alwaysShow: true,
        pick: { kind: 'commit', side: { oid: c.hash, label: c.hash.slice(0, 7) } },
      });
    };
    // Hash or ref first: a typed name resolves to one commit.
    if (/^[\w./@^~-]{1,255}$/.test(query)) {
      const one = await repository.getCommit(query).catch(() => undefined);
      if (one) add(one);
    }
    const [byMessage, byAuthor] = await Promise.all([
      repository.log({ grep: query, maxEntries: COMMIT_SEARCH_RESULTS }).catch(() => []),
      repository.log({ author: query, maxEntries: COMMIT_SEARCH_RESULTS / 2 }).catch(() => []),
    ]);
    byMessage.forEach(add);
    byAuthor.forEach(add);
    if (mine !== serial) return;
    qp.items = [...base, ...(found.size ? [{ label: 'Commits', kind: vscode.QuickPickItemKind.Separator } as Item, ...found.values()] : [])];
  };
  qp.onDidChangeValue((value) => {
    serial += 1;
    if (timer) clearTimeout(timer);
    const query = value.trim();
    if (query.length < COMMIT_SEARCH_MIN) { qp.busy = false; qp.items = base; return; }
    const mine = serial;
    qp.busy = true;
    timer = setTimeout(() => void search(query, mine).finally(() => { if (mine === serial) qp.busy = false; }), 250);
  });
  const chosen = await new Promise<Item | undefined>((resolve) => {
    qp.onDidAccept(() => resolve(qp.selectedItems[0]));
    qp.onDidHide(() => resolve(undefined));
    qp.show();
  });
  if (timer) clearTimeout(timer);
  qp.dispose();
  const pick = chosen?.pick;
  if (!pick) return undefined;
  if (pick.kind === 'working') return { kind: 'working' };
  if (pick.kind === 'commit') return { kind: 'side', side: pick.side };
  if (pick.kind === 'selected' && selected) return { kind: 'side', side: { oid: selected.oid, label: selected.oid.slice(0, 7) } };
  if (pick.kind === 'branch') {
    const tip = await repository.getBranch(pick.name).then((b) => b.commit, () => undefined);
    if (!tip) {
      void vscode.window.showInformationMessage(`Superwatch could not read the tip of ${pick.name}.`);
      return undefined;
    }
    return { kind: 'side', side: { oid: tip, label: pick.name } };
  }
  return undefined;
}

type CompareContext = { repo: Repository; checkout: Checkout; branch: string | null; subject: CompareSide; repository: GitRepository };

/** What every comparison of a menu target starts from: the subject (the commit of `target.oid`, or the
 * checkout's branch tip) and the Git extension's repository. Says why when there is none. */
async function compareContext(controller: Controller, target: MenuTarget): Promise<CompareContext | null> {
  const repo = controller.state.snapshot?.repositories.find((r) => r.id === target.repoId);
  const checkout = repo?.checkouts.find((c) => c.id === target.checkoutId);
  const main = repo?.checkouts.find((c) => c.kind === 'main');
  if (!repo || !checkout || !main) return null;
  const branch = checkout.branch.state === 'exact' ? checkout.branch.value : null;
  let subject: CompareSide;
  if (target.oid) {
    subject = { oid: target.oid, label: target.label ?? target.oid.slice(0, 7) };
  } else {
    if (branch === null) {
      void vscode.window.showInformationMessage('Detached HEAD: there is no branch to compare.');
      return null;
    }
    if (checkout.head.state !== 'exact') {
      void vscode.window.showInformationMessage(`The tip of ${branch} is not readable.`);
      return null;
    }
    subject = { oid: checkout.head.value, label: branch };
  }
  // A clone's commits are only in its own folder.
  const repository = await gitRepository(checkout.kind === 'clone' ? checkout.path : mainCheckoutDir(controller, repo.id, main.id));
  if (!repository) {
    void vscode.window.showInformationMessage('Superwatch could not reach the Git extension for this repository. Open the repository in VS Code first.');
    return null;
  }
  return { repo, checkout, branch, subject, repository };
}

/** A checkout's integration base as the Base column shows it (`origin/develop`), or why there is none. */
function baseSide(checkout: Checkout): CompareSide | string {
  return checkout.base.state === 'exact'
    ? { oid: checkout.base.value.oid, label: checkout.base.value.ref.replace(/^refs\/remotes\//, '') }
    : checkout.base.message;
}

/** What `subject` changed since it left `from`: the merge base to the tip, like a pull request. */
async function openSince(controller: Controller, target: MenuTarget, context: CompareContext, from: CompareSide): Promise<boolean> {
  const { subject, repository } = context;
  const mergeBase = await repository.getMergeBase(from.oid, subject.oid).catch(() => undefined);
  if (!mergeBase) {
    void vscode.window.showInformationMessage(`Superwatch could not find a common ancestor of ${from.label} and ${subject.label}.`);
    return false;
  }
  if (mergeBase === subject.oid) {
    void vscode.window.showInformationMessage(`${subject.label} has no commits beyond ${from.label}.`);
    return false;
  }
  return openComparison(controller, target.repoId, target.checkoutId, mergeBase, subject.oid, `${subject.label} since ${from.label}`);
}

/** The one-click comparison: this branch against its integration base, nothing asked. Read-only. */
async function compareWithBase(controller: Controller, target: MenuTarget): Promise<boolean> {
  const context = await compareContext(controller, target);
  if (!context) return false;
  const base = baseSide(context.checkout);
  if (typeof base === 'string') {
    void vscode.window.showInformationMessage(`No base to compare with: ${base}`);
    return false;
  }
  return openSince(controller, target, context, base);
}

/** The same comparison against a branch the user picks, the checkout's base first. Read-only. */
async function compareWithBranch(controller: Controller, target: MenuTarget): Promise<boolean> {
  const context = await compareContext(controller, target);
  if (!context) return false;
  const { checkout, branch, subject, repository } = context;
  const base = baseSide(checkout);
  const { integration, known } = branchNamesOf(controller);
  type Item = vscode.QuickPickItem & { name?: string };
  const items: Item[] = [
    ...(typeof base === 'string' ? [] : [{ label: base.label, description: 'base' }]),
    ...baseChoices(known, integration, branch ?? '').map((name) => ({ label: name, name,
      description: integration.includes(name) ? 'integration (local branch)' : undefined })),
  ];
  const chosen = await vscode.window.showQuickPick(items, { title: `Compare ${subject.label} with a branch`,
    placeHolder: `Shows what ${subject.label} changed since it left that branch` });
  if (!chosen) return false;
  if (!chosen.name) return typeof base === 'string' ? false : openSince(controller, target, context, base);
  const tip = await repository.getBranch(chosen.name).then((b) => b.commit, () => undefined);
  if (!tip) {
    void vscode.window.showInformationMessage(`Superwatch could not read the tip of ${chosen.name}.`);
    return false;
  }
  return openSince(controller, target, context, { oid: tip, label: chosen.name });
}

/** A commit against another commit (the two directly, the older on the left) or against the
 * working tree of its checkout. Read-only. */
async function compareCommit(controller: Controller, target: MenuTarget): Promise<boolean> {
  const context = await compareContext(controller, target);
  if (!context) return false;
  const { branch, subject, repository } = context;
  const { integration, known } = branchNamesOf(controller);
  // The commit picked with Select for Compare, when it belongs to this repository and root.
  const selected = compareBase && compareBase.root === controller.root && compareBase.repoId === target.repoId ? compareBase : null;
  const other = await pickOtherSide(repository, `Compare ${subject.label} with`, branch, known, integration, selected, subject);
  if (!other) return false;
  if (other.kind === 'working') return diffWithWorkingTree(controller, target.repoId, target.checkoutId, subject.oid);
  if (other.side.oid === subject.oid) {
    void vscode.window.showInformationMessage(`${other.side.label} and ${subject.label} point at the same commit.`);
    return false;
  }
  const mergeBase = await repository.getMergeBase(other.side.oid, subject.oid).catch(() => undefined);
  const [from, to] = mergeBase === subject.oid ? [subject, other.side] : [other.side, subject];
  return openComparison(controller, target.repoId, target.checkoutId, from.oid, to.oid);
}

function branchNamesOf(controller: Controller): { integration: readonly string[]; known: string[] } {
  const config = vscode.workspace.getConfiguration('superwatch');
  return {
    integration: branchGroups(config.get('integrationBranches'), config.get('mainBranches')).integration,
    known: controller.state.snapshot?.repositories.flatMap((r) => r.checkouts)
      .flatMap((c) => (c.branch.state === 'exact' ? [c.branch.value] : [])) ?? [],
  };
}

/** A menu that names a branch (graph): the checkout that has it checked out, checked against the snapshot;
 * else the commit the menu was opened on, labelled with the branch. The page's branch name is only looked
 * up and shown in the picker title, never run or used as a ref. */
function branchMenuTarget(controller: Controller, arg: unknown): MenuTarget | null {
  if (typeof arg !== 'object' || arg === null) return null;
  const { repoId, branch } = arg as Record<string, unknown>;
  if (typeof repoId !== 'string' || typeof branch !== 'string' || branch.length === 0 || branch.length > 255) return null;
  const repo = controller.state.snapshot?.repositories.find((r) => r.id === repoId);
  const checkoutId = repo ? checkoutOfBranch(repo.checkouts, branch) : null;
  if (checkoutId) return { repoId, checkoutId, oid: null };
  // No checkout holds the branch: compare the commit the menu was opened on (where the branch label is),
  // named by the branch. The commit and checkout are checked like any commit menu's.
  const onCommit = menuTarget(controller, arg);
  if (onCommit?.oid) return { ...onCommit, label: branch };
  void vscode.window.showInformationMessage(`Superwatch could not find ${branch} in this repository.`);
  return null;
}

/** A failed menu action, told once (nothing is retried or written). */
function showFailure(reason: unknown): false {
  const message = reason instanceof Error ? reason.message : String(reason);
  void vscode.window.showErrorMessage(`Superwatch: ${message.slice(0, 300)}`);
  return false;
}

/** What VS Code passes a webview context-menu command: the row's `data-vscode-context`.
 * Checked against the snapshot; the page never supplies text that is used. */
type MenuTarget = { repoId: string; checkoutId: string; oid: string | null; label?: string };
function menuTarget(controller: Controller | undefined, arg: unknown): MenuTarget | null {
  if (!controller || typeof arg !== 'object' || arg === null) return null;
  const { repoId, checkoutId, oid } = arg as Record<string, unknown>;
  if (typeof repoId !== 'string' || typeof checkoutId !== 'string') return null;
  const known = controller.state.snapshot?.repositories.find((r) => r.id === repoId)?.checkouts.some((c) => c.id === checkoutId);
  if (!known) return null;
  if (oid !== undefined && (typeof oid !== 'string' || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(oid))) return null;
  return { repoId, checkoutId, oid: (oid as string | undefined) ?? null };
}

/** The commit chosen with Select for Compare (one at a time), with the root it belongs
 * to: repository IDs are root-relative, so `.` of another root is another repository. */
let compareBase: { root: string; repoId: string; checkoutId: string; oid: string } | null = null;

/** Forget the compare choice (a root change or the panel closing). */
function clearCompareBase(): void {
  if (!compareBase) return;
  compareBase = null;
  void vscode.commands.executeCommand('setContext', 'superwatch.compareBase', false);
  sendCompareBase();
}

/** Tell the page which commit is selected for compare (none: null), so it can mark the row. */
function sendCompareBase(): void {
  session?.panel.send({ version: 1, type: 'compareBase', repoId: compareBase?.repoId ?? null, oid: compareBase?.oid ?? null });
}

/** The changes from `base` to `oid` in the multi-file diff. */
async function openComparison(controller: Controller, repoId: string, checkoutId: string, base: string, oid: string,
  title = `${base.slice(0, 7)} ↔ ${oid.slice(0, 7)}`): Promise<boolean> {
  const compared = await controller.compareCommits(repoId, checkoutId, oid, base);
  if (!compared.files.length) {
    void vscode.window.showInformationMessage(`No file differences between ${base.slice(0, 7)} and ${oid.slice(0, 7)}.`);
    return false;
  }
  const uris = await sideUrisFor(mainCheckoutDir(controller, repoId, checkoutId), repoId, checkoutId);
  const resources = compared.files.map((file) => {
    const left = file.change === 'added' ? null : base;
    const right = file.change === 'deleted' ? null : oid;
    return [uris(right ?? left, file.path, file.entry), uris(left, file.path, file.entry), uris(right, file.path, file.entry)];
  });
  await vscode.commands.executeCommand('vscode.changes', title, resources);
  return true;
}

/** A commit against the working tree: every path that differs between the commit and
 * the files on disk (committed since, or uncommitted now; untracked files and
 * submodules left out). */
async function diffWithWorkingTree(controller: Controller, repoId: string, checkoutId: string, oid: string): Promise<boolean> {
  const working = await controller.readWorking(repoId, checkoutId);
  const dir = checkoutDir(controller, working.workdir);
  if (!dir) {
    void vscode.window.showInformationMessage(OUTSIDE_ROOT);
    return false;
  }
  const paths = new Set<string>();
  const submodules = new Set<string>();
  for (const f of working.files) {
    if (f.entry === 'submodule') submodules.add(f.path);
    else if (f.change !== 'untracked') paths.add(f.path);
  }
  if (working.head && working.head !== oid) {
    for (const file of (await controller.compareCommits(repoId, checkoutId, working.head, oid)).files) {
      if (file.entry === 'submodule') submodules.add(file.path); else paths.add(file.path);
    }
  }
  for (const path of submodules) paths.delete(path);
  noteSkippedSubmodules(submodules.size);
  if (!paths.size) {
    if (!submodules.size) void vscode.window.showInformationMessage(`The working tree matches ${oid.slice(0, 7)}.`);
    return false;
  }
  const resources = [...paths].sort().flatMap((path) => {
    // A name that is a separator on this system is not opened from disk.
    if (process.platform === 'win32' && /[\\:]/.test(path)) return [];
    const full = insideDir(dir, path.split('/'), nodePath);
    if (!full) return [];
    const onDisk = vscode.Uri.file(full);
    const right = existsSync(full) ? onDisk : sideUri({ repoId, checkoutId, oid: null, path });
    return [[onDisk, sideUri({ repoId, checkoutId, oid, path }), right]];
  });
  if (!resources.length) return false;
  await vscode.commands.executeCommand('vscode.changes', `${oid.slice(0, 7)} ↔ Working Tree`, resources);
  return true;
}

/** Serves `superwatch-git:` sides from the engine; documents are read-only. */
function diffContentProvider(): vscode.TextDocumentContentProvider {
  return {
    provideTextDocumentContent: async (uri, token) => {
      const side = decodeSide(uri.path, uri.query);
      if (!side) throw new Error('This Superwatch file link is not valid.');
      if (side.oid === null) return '';
      const controller = session?.controller;
      if (!controller) throw new Error('Open the Superwatch dashboard to view this file.');
      const abort = new AbortController();
      token.onCancellationRequested(() => abort.abort());
      const read = () => controller.fileContent(side.repoId, side.checkoutId, side.oid!, side.path, abort.signal);
      try {
        return documentText(await read());
      } catch (error) {
        // A refresh between the click and the read: the commit is unchanged, read again.
        if (error instanceof NativeFailure && error.code === 'changedDuringRefresh') return documentText(await read());
        throw error;
      }
    },
  };
}

function handleAction(current: Session | undefined, action: BrowserAction): void {
  const controller = current?.controller;
  // The page's actions, by kind and target page (no paths or messages).
  trace.log(action.type === 'ready' ? 'page loaded' : 'action',
    action.type === 'ready' ? '' : `${action.type}${'pageId' in action ? ` ${action.pageId}` : ''}${'oid' in action ? ` ${String(action.oid).slice(0, 8)}` : ''}`);
  switch (action.type) {
    case 'ready':
      current?.panel.sendInitial(controller?.state, vscode.workspace.isTrusted, controller?.pages ?? null);
      // A (re)loaded page starts empty: send what is already loaded, not only later changes.
      controller?.replayToView();
      sendCompareBase();
      if (current?.github) current.panel.send({ version: 1, type: 'pullRequests', view: current.github.current });
      current?.panel.send({ version: 1, type: 'appearance', fontSize: configuredFontSize() });
      break;
    case 'requestRefresh':
      controller?.refresh();
      if (controller) current?.github?.update(controller.state.snapshot, current.panel.focused, true);
      break;
    case 'requestGitHubSignIn':
      if (controller) void current?.github?.signIn(controller.state.snapshot);
      break;
    case 'requestEditGroups':
      if (controller) void editGroups(controller);
      break;
    case 'requestColumns':
      if (controller) void pickColumns(controller);
      break;
    case 'setGroupBy': controller?.applyPage({ type: 'setGroupBy', pageId: action.pageId, groupBy: action.groupBy }); break;
    case 'setDateMode': controller?.applyPage({ type: 'setDateMode', pageId: action.pageId, dateMode: action.dateMode }); break;
    case 'setColumnWidth': controller?.applyPage({ type: 'setColumnWidth', column: action.column, width: action.width }); break;
    case 'setColumnOrder': controller?.applyPage({ type: 'setColumnOrder', columns: action.columns }); break;
    case 'orderGroups': controller?.applyPage({ type: 'orderGroups', names: action.names }); break;
    case 'orderMembers': controller?.applyPage({ type: 'orderMembers', section: action.section, ids: action.ids }); break;
    case 'openGitHubSetting':
      // Shows the setting; the user turns it on there.
      void vscode.commands.executeCommand('workbench.action.openSettings', `superwatch.${GITHUB_SETTING}`);
      break;
    case 'requestCompare':
      // A checkout's compare buttons (repo page summary, Base column, Wall card).
      if (controller) {
        const target = menuTarget(controller, { repoId: action.repoId, checkoutId: action.checkoutId });
        if (target) void (action.pick ? compareWithBranch : compareWithBase)(controller, target).catch(showFailure);
      }
      break;
    case 'requestLoadMore': {
      // Wall cards load a smaller page than a repository page's table.
      const wall = action.pageId === 'all-wall' || controller?.savedPage(action.pageId)?.layout === 'wall';
      controller?.loadMoreFor(action.repoId, action.checkoutId, wall ? WALL_LOAD_ROWS : undefined);
      break;
    }
    case 'requestCommitDetails':
      void controller?.commitDetails(action.repoId, action.checkoutId, action.oid);
      break;
    case 'openFileDiff':
      if (controller) void openFileDiff(controller, action);
      break;
    case 'openPullRequest':
      if (controller) void openPullRequest(controller, action);
      break;
    case 'openRun': {
      const link = current?.github ? runLink(current.github.current, action.checkoutId, action.runId) : null;
      if (link) void vscode.env.openExternal(vscode.Uri.parse(link, true));
      break;
    }
    case 'openRuns': {
      const link = current?.github ? runsLink(controller?.state.snapshot ?? null, current.github.current, action.repoId, action.checkoutId) : null;
      if (link) void vscode.env.openExternal(vscode.Uri.parse(link, true));
      break;
    }
    case 'openRepositoryOnHost': {
      const link = controller ? repositoryLink(controller.state.snapshot, action.repoId, action.checkoutId) : null;
      if (link) void vscode.env.openExternal(vscode.Uri.parse(link, true));
      break;
    }
    case 'openAllChanges':
      if (controller) void openAllChanges(controller, action);
      break;
    case 'requestWorkingChanges':
      void controller?.workingChanges(action.repoId, action.checkoutId);
      break;
    case 'openWorkingDiff':
      if (controller) void openWorkingDiff(controller, action).catch(showFailure);
      break;
    case 'openWorkingChanges':
      if (controller) void openWorkingChanges(controller, action).catch(showFailure);
      break;
    case 'compareClick': {
      // Cmd/Ctrl+click: with a commit selected for compare (this repository), compare the two directly;
      // clicking the selected commit again clears it; with none selected, this one becomes it.
      const target = menuTarget(controller, { repoId: action.repoId, checkoutId: action.checkoutId, oid: action.oid });
      if (!controller || !target?.oid) break;
      const base = compareBase && compareBase.root === controller.root && compareBase.repoId === target.repoId ? compareBase : null;
      if (!base) {
        void vscode.commands.executeCommand('superwatch.commit.selectForCompare', target);
      } else if (base.oid === target.oid) {
        clearCompareBase();
      } else {
        void openComparison(controller, target.repoId, target.checkoutId, base.oid, target.oid).catch(showFailure);
      }
      break;
    }
    case 'runCommitCommand':
      // The same context-menu command the right-click uses; its own menuTarget check runs again.
      void vscode.commands.executeCommand(`superwatch.commit.${action.command}`,
        { repoId: action.repoId, checkoutId: action.checkoutId, oid: action.oid });
      break;
    case 'memoryReport':
      trace.log('memory', pageMemoryLine(action));
      break;
    case 'requestCommand':
      // Only the listed page commands, never with page-supplied arguments.
      void vscode.commands.executeCommand(`superwatch.${action.command}`);
      break;
    case 'selectPage': controller?.applyPage({ type: 'select', pageId: action.pageId }); break;
    case 'openRepository': {
      const repo = controller?.state.snapshot?.repositories.find((r) => r.id === action.repoId);
      const checkoutId = action.checkoutId ?? repo?.checkouts.find((c) => c.kind === 'main')?.id;
      if (checkoutId) controller?.applyPage({ type: 'openDetail', checkoutId });
      break;
    }
    case 'closePage': controller?.applyPage({ type: 'close', pageId: action.pageId }); break;
    case 'pinPage': controller?.applyPage({ type: 'pin', pageId: action.pageId, pinned: action.pinned }); break;
    case 'reorderPage': controller?.applyPage({ type: 'reorder', pageId: action.pageId, index: action.index }); break;
    case 'setGraphMode': controller?.applyPage({ type: 'setMode', pageId: action.pageId, mode: action.mode }); break;
    case 'setCount': controller?.applyPage({ type: 'setCount', pageId: action.pageId, count: action.count }); break;
    case 'setWallLayout': controller?.applyPage({ type: 'setWallLayout', pageId: action.pageId, columns: action.columns, height: action.height }); break;
    case 'saveScroll': controller?.applyPage({ type: 'setScroll', pageId: action.pageId, top: action.top }); break;
    case 'requestNewPage': if (controller) void editPage(controller, null); break;
    case 'requestEditPage': if (controller) void editPage(controller, action.pageId); break;
    case 'renamePage': if (controller) void renamePage(controller, action.pageId); break;
    case 'deleteCustomPage': if (controller) void deletePage(controller, action.pageId); break;
  }
}

/** Load the addon and start the controller; only ever called in a trusted workspace. */
async function startNative(context: vscode.ExtensionContext, current: Session): Promise<boolean> {
  if (!vscode.workspace.isTrusted || current.controller) return Boolean(current.controller);
  nativeLoads += 1;
  const loaded = loadNative(context.extensionUri.fsPath);
  if (!loaded.ok) {
    void vscode.window.showErrorMessage(`Superwatch: ${loaded.message}`);
    current.panel.dispose();
    return false;
  }
  const settings = new RepositorySettings(context.workspaceState);
  const panel = current.panel;
  const github = new PullRequestWatcher({
    enabled: githubEnabled,
    token: githubToken,
    post: postGraphql,
    get: getRest,
    now: () => Date.now(),
    render: (view: GitHubView) => panel.send({ version: 1, type: 'pullRequests', view }),
  });
  current.github = github;
  const client = BackendClient.create(loaded.addon);
  client.send = trace.send(client.send.bind(client));
  const controller = new Controller({
    client,
    outlineFirst: true,
    trace: (event, detail) => trace.log(event, detail),
    settings,
    clock: {
      set: (delay, callback) => setTimeout(callback, delay),
      clear: (handle) => clearTimeout(handle as NodeJS.Timeout),
    },
    render: (state) => {
      panel.render(state);
      for (const listener of listeners) listener(state);
      github.update(state.snapshot, panel.focused);
    },
    renderHistory: (entry) => panel.renderHistory(entry),
    renderDetails: (entry) => {
      lastDetails = entry;
      panel.send({ version: 1, type: 'commitDetails', entry });
    },
    renderWorking: (entry) => panel.send({ version: 1, type: 'workingChanges', entry }),
    renderPages: (pages) => panel.send({ version: 1, type: 'pagesChanged', pages }),
    storageFor: (rootPath) => {
      let canonical = rootPath;
      try { canonical = realpathSync(rootPath); } catch { /* registration already validated the root */ }
      return new ViewStorage(context.workspaceState, vscode.Uri.file(canonical).toString(), undefined, undefined,
        (event, detail) => trace.log(event, detail));
    },
    notifyError: (message) => void vscode.window.showErrorMessage(message),
    settingsGroups: () => groupsFromSetting(vscode.workspace.getConfiguration('superwatch').get('repoGroups')),
  });
  enginesCreated += 1;
  current.controller = controller;
  panel.showTrust(true);
  const root = context.workspaceState.get<string>(ROOT_KEY)
    ?? (vscode.workspace.workspaceFolders?.length === 1 ? vscode.workspace.workspaceFolders[0].uri.fsPath : undefined);
  if (root) await controller.selectRoot(root);
  panel.updateFocus();
  return true;
}

/** Open (or reveal) the one Superwatch panel. `restored` is a panel VS Code brought back
 * after a reload; with a session already open it is closed, keeping one panel. */
async function openSession(context: vscode.ExtensionContext, restored?: vscode.WebviewPanel): Promise<Session | undefined> {
  if (session && restored) {
    restored.dispose();
    return session;
  }
  if (session) {
    session.panel.reveal();
    if (!session.controller && vscode.workspace.isTrusted) await startNative(context, session);
    return session;
  }
  // Extension-host tests cannot rely on the OS giving their window focus; only in Test
  // mode, and only when the test runner asks for it, is window focus assumed.
  const assumeWindowFocus = context.extensionMode === vscode.ExtensionMode.Test
    && process.env.SUPERWATCH_TEST_ASSUME_WINDOW_FOCUS === '1';
  const holder: { session?: Session } = {};
  const trustListener = vscode.workspace.onDidGrantWorkspaceTrust(() => {
    if (holder.session && session === holder.session) void startNative(context, holder.session);
  });
  const panel = DashboardPanel.create(context.extensionUri, {
    windowFocused: assumeWindowFocus ? () => true : undefined,
    focusChanged: (live, focused) => {
      trace.log('focus', focused ? 'gained' : live ? 'lost, still shown' : 'hidden');
      holder.session?.controller?.setAttended(focused);
      holder.session?.controller?.setLive(live);
    },
    messageContext: () => messageContext(holder.session?.controller),
    branchGroups: () => {
      const config = vscode.workspace.getConfiguration('superwatch');
      return branchGroups(config.get('integrationBranches'), config.get('mainBranches'));
    },
    tickets: () => ticketSetting(vscode.workspace.getConfiguration('superwatch').get('ticketPattern')),
    action: (action) => handleAction(holder.session, action),
    disposed: () => {
      trustListener.dispose();
      const closing = holder.session;
      if (session === closing) {
        session = undefined;
        clearCompareBase();
      }
      const controller = closing?.controller;
      closing?.github?.dispose();
      if (controller) void controller.dispose().then(() => { enginesDisposed += 1; });
    },
  }, restored);
  panelsCreated += 1;
  const created: Session = { panel };
  holder.session = created;
  session = created;
  if (!vscode.workspace.isTrusted) {
    // Explain and wait: no native load, engine, timer or repository read until trusted.
    panel.showTrust(false);
    return created;
  }
  return (await startNative(context, created)) ? created : undefined;
}

async function configureRepository(context: vscode.ExtensionContext, pathArgument?: unknown, change?: unknown) {
  const current = session?.controller;
  const root = current?.root;
  if (!current || !root) {
    void vscode.window.showWarningMessage('Open Superwatch and select a root first.');
    return;
  }
  const settings = new RepositorySettings(context.workspaceState);
  let relativePath = typeof pathArgument === 'string' ? pathArgument : undefined;
  if (!relativePath) {
    const pick = await vscode.window.showQuickPick(
      (current.state.snapshot?.repositories ?? []).map((r) => {
        const policy = settings.get(root, r.relativePath);
        return { label: r.relativePath, description: policy.base };
      }),
      { placeHolder: 'Repository to configure' },
    );
    relativePath = pick?.label;
  }
  if (!relativePath) return;
  if (change && typeof change === 'object') {
    const { base, reset } = change as { base?: string; reset?: boolean };
    if (reset) await settings.clear(root, relativePath);
    else await settings.set(root, relativePath, { base });
    current.refresh();
    return;
  }
  const existing = settings.get(root, relativePath);
  const base = await vscode.window.showInputBox({
    title: `Integration base for ${relativePath}`, value: existing.base,
    prompt: `Ref to compare against (default ${DEFAULT_POLICY.base}). A missing ref is reported, never replaced.`,
    validateInput: (value) => validateRef(value),
  });
  if (base === undefined) return;
  await settings.set(root, relativePath, { base });
  current.refresh();
}

export function activate(context: vscode.ExtensionContext): SuperwatchApi {
  const register = (id: string, run: (...args: unknown[]) => unknown) =>
    context.subscriptions.push(vscode.commands.registerCommand(id, run));

  register('superwatch.open', async () => (await openSession(context)) !== undefined);
  // The Activity Bar view holds nothing: an empty tree shows its welcome text and button.
  context.subscriptions.push(vscode.window.registerTreeDataProvider<vscode.TreeItem>('superwatch.start', {
    getTreeItem: (item) => item,
    getChildren: () => [],
  }));
  // Bring the panel back after a window reload or restart, on the page it showed.
  context.subscriptions.push(vscode.window.registerWebviewPanelSerializer(DashboardPanel.viewType, {
    deserializeWebviewPanel: async (panel) => { await openSession(context, panel); },
  }));
  register('superwatch.refresh', () => session?.controller?.refresh());
  const memoryTimer = setInterval(sampleMemory, MEMORY_INTERVAL_MS);
  context.subscriptions.push({ dispose: () => clearInterval(memoryTimer) });

  // The commit and Uncommitted Changes context menus (webview/context in package.json).
  // Read-only: copy, compare, diff, pin, and a way into Source Control for anything else.
  const onCommit = (run: (controller: Controller, target: MenuTarget & { oid: string }) => unknown) => (arg: unknown) => {
    const controller = session?.controller;
    const target = menuTarget(controller, arg);
    if (!controller || !target?.oid) return false;
    return Promise.resolve(run(controller, target as MenuTarget & { oid: string })).catch(showFailure);
  };
  register('superwatch.commit.copyHash', onCommit(async (_c, t) => { await vscode.env.clipboard.writeText(t.oid); return true; }));
  register('superwatch.commit.copySubject', onCommit(async (c, t) => {
    const commit = c.histories.findCommit(t.repoId, t.checkoutId, t.oid);
    if (!commit) return false;
    await vscode.env.clipboard.writeText(commit.subject);
    return true;
  }));
  // One branch on the commit is copied at once; several are offered in a quick pick.
  register('superwatch.commit.copyBranchName', onCommit(async (c, t) => {
    const commit = c.histories.findCommit(t.repoId, t.checkoutId, t.oid);
    const names = branchNames(commit?.refs ?? []);
    if (!names.length) {
      void vscode.window.showInformationMessage(`No branch points at ${t.oid.slice(0, 7)}.`);
      return false;
    }
    const name = names.length === 1 ? names[0]
      : await vscode.window.showQuickPick(names, { title: 'Copy branch name', placeHolder: 'Branch to copy' });
    if (!name) return false;
    await vscode.env.clipboard.writeText(name);
    return true;
  }));
  // Deletes one local branch that points at the commit (right-click on a graph row). Refuses
  // integration and main branches and any branch checked out; warns when it is not merged.
  register('superwatch.commit.deleteBranch', onCommit((c, t) => deleteLocalBranch(c, t).catch(showFailure)));
  register('superwatch.commit.selectForCompare', onCommit(async (c, t) => {
    compareBase = { root: c.root ?? '', repoId: t.repoId, checkoutId: t.checkoutId, oid: t.oid };
    await vscode.commands.executeCommand('setContext', 'superwatch.compareBase', true);
    sendCompareBase();
    vscode.window.setStatusBarMessage(`Superwatch: ${t.oid.slice(0, 7)} selected for compare`, 5000);
    return true;
  }));
  register('superwatch.commit.compareWithSelected', onCommit(async (c, t) => {
    const base = compareBase;
    // The selected commit may be any commit of this repository, in any of its checkouts.
    if (!base || base.root !== c.root || base.repoId !== t.repoId) {
      void vscode.window.showInformationMessage('Select a commit of this repository for compare first.');
      return false;
    }
    if (base.oid === t.oid) return false;
    return openComparison(c, t.repoId, t.checkoutId, base.oid, t.oid);
  }));
  register('superwatch.commit.compare', onCommit((c, t) => compareCommit(c, t)));
  register('superwatch.commit.diffWithWorkingTree', onCommit((c, t) => diffWithWorkingTree(c, t.repoId, t.checkoutId, t.oid)));
  register('superwatch.commit.pin', onCommit((_c, t) => {
    session?.panel.send({ version: 1, type: 'pinCommit', repoId: t.repoId, checkoutId: t.checkoutId, oid: t.oid });
    return true;
  }));
  register('superwatch.working.openAllChanges', (arg: unknown) => {
    const controller = session?.controller;
    const target = menuTarget(controller, arg);
    if (!controller || !target) return false;
    return openWorkingChanges(controller, target).catch(showFailure);
  });
  // The Overview's worktree menu: delete the worktree, optionally with its branch. The
  // checkout and its branch come from the snapshot; uncommitted files are counted fresh.
  const onWorktree = (alsoBranch: boolean) => (arg: unknown) => {
    const controller = session?.controller;
    const target = menuTarget(controller, arg);
    if (!controller || !target) return false;
    return deleteWorktree(controller, target, alsoBranch).catch(showFailure);
  };
  // A tab's right-click menu. The reducer ignores a page it does not have.
  const onTab = (type: 'close' | 'closeOthers') => (arg: unknown) => {
    const pageId = (arg as { pageId?: unknown } | null | undefined)?.pageId;
    if (!session?.controller || typeof pageId !== 'string') return false;
    session.controller.applyPage({ type, pageId });
    return true;
  };
  register('superwatch.tab.close', onTab('close'));
  register('superwatch.tab.closeOthers', onTab('closeOthers'));
  register('superwatch.tab.closeAll', () => {
    if (!session?.controller) return false;
    session.controller.applyPage({ type: 'closeAll' });
    return true;
  });
  const onBranch = (run: (controller: Controller, target: MenuTarget) => Promise<boolean>) => (arg: unknown) => {
    const controller = session?.controller;
    // A menu naming a branch is about that branch (the commit's own menu data comes with it).
    const named = typeof arg === 'object' && arg !== null && typeof (arg as { branch?: unknown }).branch === 'string';
    const target = named ? (controller ? branchMenuTarget(controller, arg) : null) : menuTarget(controller, arg);
    if (!controller || !target) return false;
    return run(controller, target).catch(showFailure);
  };
  register('superwatch.checkout.compareWithBase', onBranch(compareWithBase));
  register('superwatch.checkout.compareWithBranch', onBranch(compareWithBranch));
  register('superwatch.worktree.delete', onWorktree(false));
  register('superwatch.worktree.deleteWithBranch', onWorktree(true));
  register('superwatch.openSourceControl', () => vscode.commands.executeCommand('workbench.view.scm'));
  register('superwatch.selectRoot', async (arg?: unknown) => {
    const current = session ?? await openSession(context);
    const controller = current?.controller;
    if (!controller) return false;
    const path = pathArg(arg) ?? await chooseRoot();
    if (!path) return false;
    const accepted = await controller.selectRoot(path);
    if (accepted) {
      clearCompareBase();
      await context.workspaceState.update(ROOT_KEY, path);
    }
    return accepted;
  });
  register('superwatch.selectRevision', async (arg?: unknown) => {
    const current = session?.controller;
    if (!current?.root) {
      void vscode.window.showWarningMessage('Open Superwatch and select a root first.');
      return;
    }
    const revision = typeof arg === 'string' ? arg : await vscode.window.showInputBox({
      title: 'Superproject revision', value: current.state.revision,
      prompt: 'A commit-ish such as HEAD, a branch, a tag or a commit ID. Checkout status stays live.',
      validateInput: (value) => (value.trim() ? undefined : 'Enter a revision'),
    });
    if (revision !== undefined) current.selectRevision(revision);
  });
  register('superwatch.configureRepository', (path?: unknown, change?: unknown) =>
    configureRepository(context, path, change));
  register('superwatch.previousPage', () => session?.controller?.applyPage({ type: 'navigate', direction: -1 }));
  register('superwatch.nextPage', () => session?.controller?.applyPage({ type: 'navigate', direction: 1 }));
  // Alt+1…9 pass the tab number; without one, pick a page by name.
  register('superwatch.goToPage', async (number?: unknown) => {
    const controller = session?.controller;
    const pages = controller?.pages;
    if (!controller || !pages) return false;
    if (typeof number === 'number' && Number.isSafeInteger(number)) {
      const tab = pages.tabs[number - 1];
      if (tab) controller.applyPage({ type: 'select', pageId: tab.id });
      return tab !== undefined;
    }
    const chosen = await vscode.window.showQuickPick(pages.tabs.map((tab, i) => ({
      label: tab.label, description: `${i < 9 ? `${process.platform === 'darwin' ? '⌥' : 'Alt+'}${i + 1}` : ''}${tab.id === pages.active ? ' · current' : ''}`.trim(), id: tab.id,
    })), { title: 'Go to Superwatch page', placeHolder: 'Page name' });
    if (chosen) controller.applyPage({ type: 'select', pageId: chosen.id });
    return chosen !== undefined;
  });
  // Alt+R: type part of a repository's path (or its branch) and open that repository's graph.
  register('superwatch.openRepository', async () => {
    const controller = session?.controller;
    if (!controller) {
      void vscode.window.showInformationMessage('Open the Superwatch dashboard first.');
      return false;
    }
    const choices = repositoryChoices(controller.state.snapshot);
    if (!choices.length) return false;
    const chosen = await vscode.window.showQuickPick(choices.map((c) => ({
      label: c.label, description: c.description, checkoutId: c.checkoutId,
    })), { title: 'Open repository graph', placeHolder: 'Repository path or branch', matchOnDescription: true });
    if (!chosen) return false;
    controller.applyPage({ type: 'openDetail', checkoutId: chosen.checkoutId });
    return true;
  });
  register('superwatch.resetViews', async (confirmed?: unknown) => {
    const controller = session?.controller;
    if (!controller?.root) {
      void vscode.window.showWarningMessage('Open Superwatch and select a root first.');
      return false;
    }
    // Only tests may skip the confirmation, and only in Test extension mode.
    const skip = confirmed === true && context.extensionMode === vscode.ExtensionMode.Test;
    if (!skip) {
      const choice = await vscode.window.showWarningMessage(
        'Reset Superwatch views for this superproject?',
        { modal: true, detail: `Custom pages, open tabs and view settings for ${controller.root} are cleared. Other superprojects, exported files and repository contents are not touched.` },
        'Reset');
      if (choice !== 'Reset') return false;
    }
    await controller.resetViews();
    return true;
  });
  // Tests (Test extension mode only) may pass the dialog result: a Uri, or null for "cancelled".
  const testMode = context.extensionMode === vscode.ExtensionMode.Test;
  register('superwatch.exportPages', async (target?: unknown) => {
    const controller = session?.controller;
    if (!controller?.root) {
      void vscode.window.showWarningMessage('Open Superwatch and select a root first.');
      return false;
    }
    const document = exportDocument(controller.savedViews);
    if (document.pages.length === 0) {
      void vscode.window.showInformationMessage('There are no custom pages to export yet.');
      return false;
    }
    const uri = testMode && target !== undefined
      ? (target instanceof vscode.Uri ? target : undefined)
      : await vscode.window.showSaveDialog({ title: 'Export Superwatch pages', saveLabel: 'Export',
        filters: { 'Superwatch pages': ['json'] } });
    if (!uri) return false;
    await vscode.workspace.fs.writeFile(uri, new TextEncoder().encode(`${JSON.stringify(document, null, 2)}\n`));
    void vscode.window.showInformationMessage(`Exported ${document.pages.length} page(s).`);
    return true;
  });
  register('superwatch.importPages', async (source?: unknown, options?: unknown) => {
    const controller = session?.controller;
    const snapshot = controller?.state.snapshot ?? null;
    if (!controller?.root) {
      void vscode.window.showWarningMessage('Open Superwatch and select a root first.');
      return false;
    }
    const uri = testMode && source !== undefined
      ? (source instanceof vscode.Uri ? source : undefined)
      : (await vscode.window.showOpenDialog({ title: 'Import Superwatch pages', openLabel: 'Import',
        canSelectMany: false, filters: { 'Superwatch pages': ['json'] } }))?.[0];
    if (!uri) return false;
    let document;
    try {
      const stat = await vscode.workspace.fs.stat(uri);
      if (stat.size > MAX_IMPORT_BYTES) throw new TransferError('The file is larger than 1 MiB.');
      document = parseImport(await vscode.workspace.fs.readFile(uri));
    } catch (error) {
      void vscode.window.showErrorMessage(`Superwatch cannot import this file: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
    const preview = previewImport(document, controller.savedViews, snapshot);
    const scripted = testMode && typeof options === 'object' && options !== null ? options as { confirm?: boolean } : null;
    // Map unresolved sources to registered checkouts, or keep them visibly unavailable.
    const mappings = new Map<string, Selector>();
    if (!scripted && snapshot) {
      for (const entry of preview.unresolved) {
        const label = selectorLabel(entry.selector.repo, entry.selector.worktree);
        const choices = [{ label: 'Keep as unavailable', description: '', id: '' },
          ...sourceItems(snapshot, undefined).map((item) => ({ label: item.label, description: item.description, id: item.id }))];
        const pick = await vscode.window.showQuickPick(choices,
          { title: `“${label}” is not in this superproject (used by ${entry.pages.join(', ')})` });
        if (!pick) return false;
        if (pick.id) {
          const checkout = snapshot.repositories.flatMap((r) => r.checkouts.map((c) => ({ r, c }))).find((x) => x.c.id === pick.id);
          if (checkout) mappings.set(selectorKey(entry.selector), {
            repo: checkout.r.relativePath, worktree: selectorName(checkout.c) });
        }
      }
    }
    const confirmed = scripted ? scripted.confirm === true : (await vscode.window.showInformationMessage(
      `Import ${preview.pages.length} page(s)?`,
      { modal: true, detail: `${preview.pages.map((p) => `• ${p.name} (${p.layout}, ${p.sources} source(s))`).join('\n')}`
        + `${preview.unresolved.length ? `\n${preview.unresolved.length - mappings.size} source(s) stay unavailable.` : ''}`
        + '\nPages are added with new IDs; existing pages are not changed.' },
      'Import')) === 'Import';
    if (!confirmed) return false;
    let next;
    try {
      next = applyImport(controller.savedViews, document, mappings, () => `page:${randomUUID()}`);
    } catch (error) {
      void vscode.window.showErrorMessage(`Superwatch did not import: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
    await controller.applyImported(next);
    return true;
  });
  context.subscriptions.push({ dispose: () => session?.panel.dispose() });
  context.subscriptions.push(vscode.workspace.registerTextDocumentContentProvider(DIFF_SCHEME, diffContentProvider()));
  // Branch colour and ticket settings apply to an open dashboard immediately.
  context.subscriptions.push(vscode.workspace.onDidChangeConfiguration((event) => {
    if (event.affectsConfiguration('superwatch.repoGroups')) session?.controller?.groupsChanged();
    if (event.affectsConfiguration('superwatch.fontSize')) {
      session?.panel.send({ version: 1, type: 'appearance', fontSize: configuredFontSize() });
    }
    if (event.affectsConfiguration(`superwatch.${GITHUB_SETTING}`)) {
      // Turning it on checks at once; turning it off stops and clears.
      const state = session?.controller?.state;
      session?.github?.update(state?.snapshot ?? null, session.panel.focused, true);
    }
    if (!['integrationBranches', 'mainBranches', 'ticketPattern'].some((name) => event.affectsConfiguration(`superwatch.${name}`))) return;
    const controller = session?.controller;
    if (session && controller) session.panel.render(controller.state);
  }));

  return {
    panelsCreated: () => panelsCreated,
    sessionOpen: () => session !== undefined,
    enginesCreated: () => enginesCreated,
    enginesDisposed: () => enginesDisposed,
    nativeLoads: () => nativeLoads,
    rejectedMessages: () => session?.panel.rejectedMessages ?? 0,
    acceptedMessages: () => session?.panel.acceptedMessages ?? 0,
    historyMessages: () => session?.panel.historyMessages ?? 0,
    activePage: () => session?.controller?.pages.active,
    testing: context.extensionMode === vscode.ExtensionMode.Test ? {
      applyPage: (action) => session?.controller?.applyPage(action),
      history: (key) => session?.controller?.histories.get(key),
      pages: () => session?.controller?.pages,
      requestDetails: (repoId, checkoutId, oid) => void session?.controller?.commitDetails(repoId, checkoutId, oid),
      details: () => lastDetails,
      working: () => session?.controller?.shownWorking ?? null,
      traceLines: () => [...trace.recent],
      openFileDiff: async (repoId, checkoutId, oid, path) =>
        session?.controller ? openFileDiff(session.controller, { repoId, checkoutId, oid, path }) : false,
      pullRequestLink: (repoId, checkoutId, number) =>
        session?.controller ? pullRequestLink(session.controller, { repoId, checkoutId, number }) : null,
      postFromPage: (message) => session?.panel.receive(message),
      panelIcon: () => {
        const icon = session?.panel.panel.iconPath as { light: vscode.Uri; dark: vscode.Uri } | undefined;
        return icon ? { light: icon.light.fsPath, dark: icon.dark.fsPath } : null;
      },
      openAllChanges: async (repoId, checkoutId, oid) =>
        session?.controller ? openAllChanges(session.controller, { repoId, checkoutId, oid }) : false,
      restorePanel: async (panel) => { await openSession(context, panel); },
      panelRetains: () => session?.panel.retainsContext ?? null,
      sampleMemory,
      panelsReplaced: () => DashboardPanel.replaced,
      closePanel: () => session?.panel.dispose(),
      githubRequests: () => session?.github?.requests ?? 0,
      github: () => session?.github?.current ?? null,
      counters: () => session?.controller ? {
        snapshotReads: session.controller.snapshotReads,
        historyRequests: session.controller.histories.requests,
        panelVisible: session.panel.panel.visible,
        focusLog: [...session.panel.focusLog],
      } : undefined,
    } : undefined,
    state: () => session?.controller?.state,
    focused: () => session?.panel.focused ?? false,
    waitForState: (predicate, timeoutMs = 20_000) => new Promise((resolve, reject) => {
      const current = session?.controller?.state;
      if (current && predicate(current)) return resolve(current);
      const listener = (state: ViewState) => {
        if (!predicate(state)) return;
        clearTimeout(timer);
        listeners.delete(listener);
        resolve(state);
      };
      const timer = setTimeout(() => {
        listeners.delete(listener);
        reject(new Error('timed out waiting for state'));
      }, timeoutMs);
      listeners.add(listener);
    }),
  };
}

export function deactivate(): Thenable<void> | undefined {
  return session?.controller?.dispose();
}
