// Real Extension Development Host tests. Cases run in order and share one window.
import * as assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as vscode from 'vscode';
import { existsSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { gitSides } from '../../src/gitext';
import { join } from 'node:path';

// Local copy of the test API shape (the extension sources are outside this rootDir).
interface ViewState {
  rootPath: string | null;
  revision: string;
  snapshot: { resolvedRevision: string; revision: string; repositories: { relativePath: string }[] } | null;
  lastError: { message: string } | null;
  focused: boolean;
}
interface SuperwatchApi {
  panelsCreated(): number;
  sessionOpen(): boolean;
  enginesDisposed(): number;
  state(): ViewState | undefined;
  focused(): boolean;
  rejectedMessages(): number;
  acceptedMessages(): number;
  activePage(): string | undefined;
  testing?: {
    applyPage(action: unknown): void;
    history(key: unknown): { state: string; history?: { commits: { oid: string; subject: string }[]; pointerOid: string | null } } | undefined;
    pages(): { active: string; tabs: { id: string; label: string }[]; groups: { name: string; source: string; members: string[] }[] } | undefined;
    counters(): { snapshotReads: number; historyRequests: number; panelVisible: boolean; focusLog: string[] } | undefined;
    requestDetails(repoId: string, checkoutId: string, oid: string): void;
    openFileDiff(repoId: string, checkoutId: string, oid: string, path: string): Promise<boolean>;
    pullRequestLink(repoId: string, checkoutId: string, number: number): string | null;
    postFromPage(message: unknown): void;
    panelIcon(): { light: string; dark: string } | null;
    restorePanel(panel: vscode.WebviewPanel): Promise<void>;
    panelRetains(): boolean | null;
    sampleMemory(): void;
    panelsReplaced(): number;
    closePanel(): void;
    openAllChanges(repoId: string, checkoutId: string, oid: string): Promise<boolean>;
    githubRequests(): number;
    traceLines(): string[];
    working(): { repoId: string; checkoutId: string; changes: { head: string | null; workdir: string | null;
      files: { path: string; change: string; entry: string; staged: boolean; unstaged: boolean }[] } | null } | null;
    github(): { status: string; byCheckout: Record<string, unknown>; skipped: Record<string, string> } | null;
    details(): { oid: string; state: string; error: { message: string } | null; details: {
      author: { name: string }; message: string; comparedTo: string | null;
      files: { path: string; change: string; entry: string; additions: number | null; deletions: number | null }[];
    } | null } | null;
  };
  waitForState(predicate: (state: ViewState) => boolean, timeoutMs?: number): Promise<ViewState>;
}

const fixture = process.env.SUPERWATCH_FIXTURE ?? '';
// GIT_OPTIONAL_LOCKS=0: the test's own `git status` must not refresh (rewrite) the index,
// or the read-only byte manifest would catch the oracle instead of the extension.
const gitEnv = { ...process.env, GIT_OPTIONAL_LOCKS: '0' };
const rev = (spec: string) => execFileSync('git', ['rev-parse', spec], { cwd: fixture, encoding: 'utf8', env: gitEnv }).trim();
let api: SuperwatchApi;

const COMMANDS = ['open', 'refresh', 'selectRoot', 'selectRevision', 'configureRepository',
  'previousPage', 'nextPage', 'exportPages', 'importPages', 'resetViews'].map((c) => `superwatch.${c}`);

async function until(check: () => boolean, what: string, timeoutMs = 15_000): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

function activeIsPanel(): boolean {
  const input = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
  return input instanceof vscode.TabInputWebview && input.viewType.endsWith('superwatch.dashboard');
}

export const cases: [string, () => Promise<void>][] = [
  ['all commands are registered and the extension activates', async () => {
    const extension = vscode.extensions.getExtension<SuperwatchApi>('shdennlin.superwatch');
    assert.ok(extension, 'extension present');
    api = await extension.activate();
    const commands = await vscode.commands.getCommands(true);
    for (const id of COMMANDS) assert.ok(commands.includes(id), `${id} registered`);
    assert.equal(vscode.workspace.isTrusted, true);
  }],

  ['open creates one panel and reuses it', async () => {
    assert.equal(await vscode.commands.executeCommand('superwatch.open'), true);
    assert.equal(await vscode.commands.executeCommand('superwatch.open'), true);
    assert.equal(api.panelsCreated(), 1);
    assert.equal(api.sessionOpen(), true);
    await until(activeIsPanel, 'the panel to be the active tab');
  }],

  ['the single workspace folder becomes the root and a focused panel reads a snapshot', async () => {
    // OS window focus is assumed by the runner (Test mode only); panel activity is real.
    const state = await api.waitForState((s) => s.snapshot !== null);
    assert.equal(state.rootPath, fixture);
    assert.equal(state.snapshot?.resolvedRevision, rev('HEAD'));
    // Root + 12 recorded modules + 1 nested occurrence.
    const paths = state.snapshot!.repositories.map((r) => r.relativePath);
    assert.equal(paths.length, 14);
    assert.ok(paths.includes('services/m03/script/tools') && paths.includes('tools/m12'));
    assert.equal(api.focused(), true);
    await until(() => api.acceptedMessages() > 0, 'the packaged webview bundle to send ready');
    assert.equal(api.rejectedMessages(), 0);
  }],

  ['a valid revision replaces the snapshot; an invalid one keeps it', async () => {
    await vscode.commands.executeCommand('superwatch.selectRevision', 'HEAD~1');
    const older = await api.waitForState((s) => s.revision === 'HEAD~1');
    assert.equal(older.snapshot?.resolvedRevision, rev('HEAD~1'));
    assert.equal(older.snapshot?.revision, 'HEAD~1');
    await vscode.commands.executeCommand('superwatch.selectRevision', 'no-such-revision');
    await new Promise((resolve) => setTimeout(resolve, 1500));
    const kept = api.state()!;
    assert.equal(kept.revision, 'HEAD~1');
    assert.equal(kept.snapshot?.resolvedRevision, rev('HEAD~1'));
    await vscode.commands.executeCommand('superwatch.selectRevision', 'HEAD');
    await api.waitForState((s) => s.revision === 'HEAD');
  }],

  ['an editor taking focus unfocuses the panel; returning focuses it again', async () => {
    const doc = await vscode.workspace.openTextDocument({ content: 'focus probe' });
    await vscode.window.showTextDocument(doc, { viewColumn: vscode.ViewColumn.Active, preview: false });
    await until(() => !api.focused(), 'the panel to lose focus');
    assert.equal(api.state()?.live, false);
    await vscode.commands.executeCommand('superwatch.open');
    await until(() => api.focused(), 'the panel to regain focus');
    assert.equal(api.panelsCreated(), 1, 'reveal reuses the panel');
  }],

  ['a shown but inactive split group keeps reading, slowly; a hidden panel issues no native query', async () => {
    const counters = () => api.testing!.counters()!;
    await until(() => api.focused(), 'the panel to be focused');
    const doc = await vscode.workspace.openTextDocument({ content: 'split probe' });
    await vscode.window.showTextDocument(doc, { viewColumn: vscode.ViewColumn.Beside, preview: false });
    await until(() => !api.focused(), 'the panel to lose focus to the split editor');
    assert.equal(counters().panelVisible, true, 'the panel is still visible in its group');
    assert.equal(api.state()?.live, true);
    const shown = counters().snapshotReads;
    await until(() => counters().snapshotReads > shown, 'a read while only shown', 45_000);
    await vscode.commands.executeCommand('superwatch.open');
    await until(() => api.focused(), 'the panel to regain focus');
    await vscode.commands.executeCommand('workbench.action.closeEditorsInOtherGroups');

    // Now hide it: another editor in the same group.
    await vscode.window.showTextDocument(doc, { viewColumn: vscode.ViewColumn.Active, preview: false });
    await until(() => !counters().panelVisible, 'the panel to be hidden');
    assert.equal(api.state()?.live, false);
    const before = counters();
    const tabs = () => vscode.window.tabGroups.all.map((g) => g.tabs.map((t) => `${t.isActive ? '*' : ''}${t.label}`).join('|')).join(' || ');
    await new Promise((resolve) => setTimeout(resolve, 30_000));
    const idle = counters();
    // On failure, say whether the panel came back and what the editor groups held.
    const why = `focus log: ${idle.focusLog.slice(before.focusLog.length).join('; ') || 'no change'}; tabs: ${tabs()}`;
    assert.equal(idle.snapshotReads, before.snapshotReads, `no snapshot read while hidden (${why})`);
    assert.equal(idle.historyRequests, before.historyRequests, 'no history request while hidden');
    await vscode.commands.executeCommand('superwatch.open');
    await until(() => api.focused(), 'the panel to regain focus');
    await until(() => counters().snapshotReads > idle.snapshotReads, 'one refresh on return');
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    assert.equal(counters().snapshotReads, idle.snapshotReads + 1, 'exactly one generation, not missed ticks');
  }],

  ['Go to Page with a number (Alt+1…9) selects that tab; a missing tab changes nothing', async () => {
    assert.equal(await vscode.commands.executeCommand('superwatch.goToPage', 2), true);
    assert.equal(api.activePage(), 'all-wall');
    assert.equal(await vscode.commands.executeCommand('superwatch.goToPage', 1), true);
    assert.equal(api.activePage(), 'overview');
    assert.equal(await vscode.commands.executeCommand('superwatch.goToPage', 9), false);
    assert.equal(api.activePage(), 'overview');
    const keys = (vscode.extensions.getExtension('shdennlin.superwatch')!.packageJSON.contributes.keybindings as { key: string; args?: number; when?: string }[])
      .filter((k) => /^alt\+[1-9]$/.test(k.key));
    assert.deepEqual(keys.map((k) => [k.key, k.args, k.when]), [1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) => [`alt+${n}`, n, 'superwatch.active']));
    // Cmd/Ctrl + digit is left to VS Code (its editor tabs and groups).
    const all = vscode.extensions.getExtension('shdennlin.superwatch')!.packageJSON.contributes.keybindings as
      { key: string; mac?: string }[];
    assert.deepEqual(all.filter((k) => /^(ctrl|cmd)\+[0-9]$/.test(k.key) || /^(ctrl|cmd)\+[0-9]$/.test(k.mac ?? '')), []);
  }],

  ['native previous/next page commands move through the same page reducer', async () => {
    assert.equal(api.activePage(), 'overview');
    await vscode.commands.executeCommand('superwatch.nextPage');
    assert.equal(api.activePage(), 'all-wall');
    await vscode.commands.executeCommand('superwatch.nextPage');
    assert.equal(api.activePage(), 'overview', 'wraps around');
    await vscode.commands.executeCommand('superwatch.previousPage');
    assert.equal(api.activePage(), 'all-wall');
    await vscode.commands.executeCommand('superwatch.previousPage');
  }],

  ['opening a repository tab streams its real native history in both modes', async () => {
    assert.ok(api.testing, 'test hooks exist in Test mode');
    const checkoutId = 'services/m01#main';
    api.testing.applyPage({ type: 'openDetail', checkoutId });
    assert.equal(api.activePage(), `detail:${checkoutId}`);
    // A repository page reads at least 300 recent rows (REPO_PAGE_ROWS).
    const recent = { repoId: 'services/m01', checkoutId, mode: 'recent', count: 300, radius: 5 };
    await until(() => api.testing!.history(recent)?.state === 'ready', 'the recent history');
    assert.deepEqual(api.testing.history(recent)?.history?.commits.map((c) => c.subject), ['m01 recorded']);
    api.testing.applyPage({ type: 'setMode', pageId: `detail:${checkoutId}`, mode: 'pointer' });
    const pointer = { repoId: 'services/m01', checkoutId, mode: 'pointer', count: 20, radius: 5 };
    await until(() => api.testing!.history(pointer)?.state === 'ready', 'the pointer history');
    const data = api.testing.history(pointer)!.history!;
    assert.equal(data.pointerOid, data.commits[0].oid, 'the recorded pointer is in the window');
    api.testing.applyPage({ type: 'close', pageId: `detail:${checkoutId}` });
    assert.equal(api.activePage(), 'all-wall');
    api.testing.applyPage({ type: 'select', pageId: 'overview' });
  }],

  ['GitHub stays off by default; turned on, repositories without a github.com remote are skipped and nothing is sent', async () => {
    const config = vscode.workspace.getConfiguration('superwatch');
    assert.equal(config.get('github.pullRequests'), false);
    await vscode.commands.executeCommand('superwatch.refresh');
    await until(() => api.state()?.snapshot !== null, 'a snapshot');
    assert.equal(api.testing!.github()?.status, 'off');
    assert.equal(api.testing!.githubRequests(), 0);
    try {
      await config.update('github.pullRequests', true, vscode.ConfigurationTarget.Global);
      // The fixture repositories have no remotes: nothing to ask, so no token and no request.
      await until(() => api.testing!.github()?.status === 'ready', 'the checked state');
      const view = api.testing!.github()!;
      assert.deepEqual(view.byCheckout, {});
      assert.equal(view.skipped['.#main'], 'no hosted remote');
      assert.equal(api.testing!.githubRequests(), 0, 'nothing is sent');
    } finally {
      await config.update('github.pullRequests', undefined, vscode.ConfigurationTarget.Global);
    }
    await until(() => api.testing!.github()?.status === 'off', 'off again');
  }],

  ['the page link Turn on in Settings opens the VS Code Settings editor at the GitHub setting', async () => {
    const before = api.acceptedMessages();
    api.testing!.postFromPage({ type: 'openGitHubSetting' });
    assert.equal(api.acceptedMessages(), before + 1, 'the message passes validation');
    await until(() => vscode.window.tabGroups.all.some((g) => g.tabs.some((t) => t.label === 'Settings' && t.isActive)),
      'the Settings editor to open');
    await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
  }],

  ['repository groups come from the setting and from Superwatch, which override the setting', async () => {
    const config = vscode.workspace.getConfiguration('superwatch');
    const groups = () => api.testing!.pages()!.groups.map((g) => `${g.name}:${g.source}:${g.members.join(',')}`);
    try {
      await config.update('repoGroups', { svc: ['services/m01', 'm02'], 'bad name': ['x'] }, vscode.ConfigurationTarget.Global);
      await until(() => groups().includes('svc:settings:services/m01,m02'), 'the settings group');
      api.testing!.applyPage({ type: 'saveGroup', name: 'svc', members: ['tools/m07'] });
      assert.deepEqual(groups(), ['svc:workspace:tools/m07']);
      api.testing!.applyPage({ type: 'deleteGroup', name: 'svc' });
      assert.deepEqual(groups(), ['svc:settings:services/m01,m02']);
    } finally {
      await config.update('repoGroups', undefined, vscode.ConfigurationTarget.Global);
    }
    await until(() => groups().length === 0, 'no groups again');
  }],

  ['Open all changes shows the files of a commit in the VS Code multi-file diff, read from objects', async () => {
    const oid = rev('HEAD');
    assert.equal(await api.testing!.openAllChanges('.', '.#main', oid), true);
    await until(() => vscode.window.tabGroups.activeTabGroup.activeTab?.label.startsWith(oid.slice(0, 7)) === true, 'the changes editor');
    await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
    // A commit that is not in the repository opens nothing.
    assert.equal(await api.testing!.openAllChanges('.', '.#main', 'f'.repeat(40)), false);
    // Leave the panel focused for the cases after this one.
    await vscode.commands.executeCommand('superwatch.open');
    await until(() => api.focused(), 'the panel to be focused again');
  }],

  ['the extension and its panel tab carry the Superwatch icon', async () => {
    const extension = vscode.extensions.getExtension('shdennlin.superwatch')!;
    assert.equal(extension.packageJSON.icon, 'assets/icon.png');
    const icon = api.testing!.panelIcon();
    assert.ok(icon, 'the panel has an icon');
    assert.match(icon.light, /assets\/tab-light\.svg$/);
    assert.match(icon.dark, /assets\/tab-dark\.svg$/);
    for (const file of ['assets/icon.png', 'assets/tab-light.svg', 'assets/tab-dark.svg']) {
      await vscode.workspace.fs.stat(vscode.Uri.joinPath(extension.extensionUri, file));
    }
  }],

  ['uncommitted changes are listed and diffed against HEAD without writing the repository', async () => {
    const root = fixture;
    const tracked = execFileSync('git', ['ls-files'], { cwd: root, encoding: 'utf8', env: gitEnv }).split('\n')
      .find((p) => p && !p.startsWith('.git') && !p.includes('/'));
    const scratch = path.join(root, 'superwatch-scratch.txt');
    const original = tracked ? readFileSync(path.join(root, tracked)) : null;
    try {
      writeFileSync(scratch, 'scratch\n');
      if (tracked) writeFileSync(path.join(root, tracked), Buffer.concat([original!, Buffer.from('edited\n')]));
      const reads = api.testing!.counters()!.snapshotReads;
      await vscode.commands.executeCommand('superwatch.refresh');
      const untracked = () => {
        const status = api.state()?.snapshot?.repositories.find((r) => r.id === '.')?.checkouts[0]?.status;
        return status?.state === 'exact' ? status.value.untracked : 0;
      };
      await until(() => api.testing!.counters()!.snapshotReads > reads && untracked() > 0, 'a snapshot with the edits');
      const generation = api.state()!.snapshot!.generation;
      api.testing!.postFromPage({ type: 'requestWorkingChanges', repoId: '.', checkoutId: '.#main', generation });
      await until(() => api.testing!.working()?.changes?.files.some((f) => f.path === 'superwatch-scratch.txt') === true, 'the listed changes');
      const changes = api.testing!.working()!.changes!;
      assert.equal(changes.workdir, '.');
      assert.equal(changes.head, rev('HEAD'));
      assert.deepEqual(changes.files.find((f) => f.path === 'superwatch-scratch.txt'),
        { path: 'superwatch-scratch.txt', change: 'untracked', entry: 'file', staged: false, unstaged: true });
      if (tracked) {
        assert.deepEqual(changes.files.find((f) => f.path === tracked), { path: tracked, change: 'modified', entry: 'file', staged: false, unstaged: true });
        api.testing!.postFromPage({ type: 'openWorkingDiff', repoId: '.', checkoutId: '.#main', path: tracked });
        await until(() => vscode.window.tabGroups.activeTabGroup.activeTab?.label === `${tracked} (HEAD ↔ Working Tree)`, 'the working diff');
        await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
        // A commit against the working tree includes the edited file.
        assert.equal(await vscode.commands.executeCommand('superwatch.commit.diffWithWorkingTree',
          { repoId: '.', checkoutId: '.#main', oid: rev('HEAD') }), true);
        await until(() => vscode.window.tabGroups.activeTabGroup.activeTab?.label.startsWith(`${rev('HEAD').slice(0, 7)} ↔ Working Tree`) === true,
          'the working-tree comparison');
        await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
      }
      // A path the host did not list is never opened.
      const before = vscode.window.tabGroups.activeTabGroup.activeTab?.label;
      api.testing!.postFromPage({ type: 'openWorkingDiff', repoId: '.', checkoutId: '.#main', path: '../outside.txt' });
      await new Promise((resolve) => setTimeout(resolve, 300));
      assert.equal(vscode.window.tabGroups.activeTabGroup.activeTab?.label, before);
    } finally {
      rmSync(scratch, { force: true });
      if (tracked && original) writeFileSync(path.join(root, tracked), original);
      await vscode.commands.executeCommand('superwatch.open');
      await until(() => api.focused(), 'the panel to be focused again');
    }
  }],

  ['the commit menu copies, compares and refuses targets that are not in the snapshot', async () => {
    const head = rev('HEAD');
    const parent = rev('HEAD~1');
    const target = (oid: string) => ({ webview: 'superwatch.dashboard', webviewSection: 'commit', repoId: '.', checkoutId: '.#main', oid });
    assert.equal(await vscode.commands.executeCommand('superwatch.commit.copyHash', target(head)), true);
    assert.equal(await vscode.env.clipboard.readText(), head);
    // Unknown checkouts and malformed IDs do nothing.
    await vscode.env.clipboard.writeText('unchanged');
    assert.equal(await vscode.commands.executeCommand('superwatch.commit.copyHash', { ...target(head), repoId: 'nope' }), false);
    assert.equal(await vscode.commands.executeCommand('superwatch.commit.copyHash', { ...target(head), oid: 'HEAD' }), false);
    assert.equal(await vscode.env.clipboard.readText(), 'unchanged');
    // Compare: pick the parent, then compare HEAD with it.
    assert.equal(await vscode.commands.executeCommand('superwatch.commit.selectForCompare', target(parent)), true);
    assert.equal(await vscode.commands.executeCommand('superwatch.commit.compareWithSelected', target(head)), true);
    // VS Code adds the file count to a multi-file diff title.
    await until(() => vscode.window.tabGroups.activeTabGroup.activeTab?.label.startsWith(`${parent.slice(0, 7)} ↔ ${head.slice(0, 7)} (`) === true,
      'the comparison');
    await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
    // One click: the branch against its base, nothing asked. The root is on its base, so there
    // is nothing to show until its base is a ref one commit back (a temporary one in the fixture).
    const root = { webviewSection: 'checkout', repoId: '.', checkoutId: '.#main' };
    const compare = () => vscode.commands.executeCommand<boolean>('superwatch.checkout.compareWithBase', root);
    assert.equal(await compare(), false);
    const git = (args: string[]) => execFileSync('git', args, { cwd: fixture, encoding: 'utf8', env: gitEnv });
    git(['update-ref', 'refs/heads/sw-test-base', parent]);
    try {
      await vscode.commands.executeCommand('superwatch.configureRepository', '.', { base: 'sw-test-base' });
      let opened = false;
      for (let tries = 0; !opened && tries < 50; tries++) {
        await new Promise((resolve) => setTimeout(resolve, 200));
        opened = await compare() === true;
      }
      assert.ok(opened, 'the comparison with the base opens once the snapshot has it');
      await until(() => vscode.window.tabGroups.activeTabGroup.activeTab?.label.startsWith('develop since ') === true
        && vscode.window.tabGroups.activeTabGroup.activeTab.label.includes('sw-test-base'),
        'the comparison with the base');
      await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
    } finally {
      await vscode.commands.executeCommand('superwatch.configureRepository', '.', { reset: true });
      git(['update-ref', '-d', 'refs/heads/sw-test-base']);
    }
    assert.equal(await vscode.commands.executeCommand('superwatch.commit.pin', target(head)), true);
    await vscode.commands.executeCommand('superwatch.openSourceControl');
    await vscode.commands.executeCommand('superwatch.open');
    await until(() => api.focused(), 'the panel to be focused again');
  }],

  ['opening a file over the panel and coming back does not reload the page (counted in the trace)', async () => {
    const config = vscode.workspace.getConfiguration('superwatch');
    const loads = () => api.testing!.traceLines().filter((l) => / page loaded$/.test(l)).length;
    try {
      await config.update('trace', true, vscode.ConfigurationTarget.Global);
      await vscode.commands.executeCommand('superwatch.open');
      await until(() => api.focused(), 'the panel to be focused');
      // A page action while traced, so the page is known to be up before counting.
      api.testing!.postFromPage({ type: 'requestRefresh' });
      await new Promise((resolve) => setTimeout(resolve, 500));
      const before = loads();
      for (let round = 0; round < 3; round++) {
        // Like opening a diff: another editor takes the panel's place, then the panel comes back.
        const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(path.join(fixture, '.gitmodules')));
        await vscode.window.showTextDocument(doc, { viewColumn: vscode.ViewColumn.Active, preview: round > 0 });
        await until(() => !api.focused(), 'the panel to be hidden');
        await new Promise((resolve) => setTimeout(resolve, 300));
        await vscode.commands.executeCommand('superwatch.open');
        await until(() => api.focused(), 'the panel to be back');
        await new Promise((resolve) => setTimeout(resolve, 700));
      }
      assert.equal(loads() - before, 0, `page reloads after 3 round trips: ${loads() - before}`);
    } finally {
      await config.update('trace', undefined, vscode.ConfigurationTarget.Global);
      const opened = vscode.window.tabGroups.all.flatMap((g) => g.tabs)
        .filter((t) => t.input instanceof vscode.TabInputText && t.input.uri.fsPath.endsWith('.gitmodules'));
      await vscode.window.tabGroups.close(opened);
      await vscode.commands.executeCommand('superwatch.open');
      await until(() => api.focused(), 'the panel to be focused again');
    }
  }],

  ['J: a commit chosen for compare is forgotten when the root is selected again', async () => {
    const target = (oid: string) => ({ webviewSection: 'commit', repoId: '.', checkoutId: '.#main', oid });
    assert.equal(await vscode.commands.executeCommand('superwatch.commit.selectForCompare', target(rev('HEAD~1'))), true);
    assert.equal(await vscode.commands.executeCommand('superwatch.selectRoot', fixture), true);
    await api.waitForState((s) => s.snapshot !== null);
    assert.equal(await vscode.commands.executeCommand('superwatch.commit.compareWithSelected', target(rev('HEAD'))), false,
      'the earlier choice belonged to the previous root selection');
    await vscode.commands.executeCommand('superwatch.open');
    await until(() => api.focused(), 'the panel to be focused again');
  }],

  ['selecting a root again after snapshots have run works (root registration is never stale)', async () => {
    const reads = api.testing!.counters()!.snapshotReads;
    assert.ok(reads > 0, 'snapshots have run before this case');
    assert.equal(await vscode.commands.executeCommand('superwatch.selectRoot', fixture), true);
    await until(() => api.testing!.counters()!.snapshotReads > reads && api.state()?.snapshot !== null, 'a snapshot of the reselected root');
    await vscode.commands.executeCommand('superwatch.open');
    await until(() => api.focused(), 'the panel to be focused again');
  }],

  ['an Overview column width from the page is saved with the views and can be reset', async () => {
    const widths = () => (api.testing!.pages() as unknown as { columnWidths?: Record<string, number> } | undefined)?.columnWidths;
    api.testing!.postFromPage({ type: 'setColumnWidth', column: 'branch', width: 140 });
    await until(() => widths()?.branch === 140, 'the saved width');
    // Out-of-range widths never reach the views.
    api.testing!.postFromPage({ type: 'setColumnWidth', column: 'branch', width: 5 });
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(widths()?.branch, 140);
    api.testing!.postFromPage({ type: 'setColumnWidth', column: 'branch', width: null });
    await until(() => widths() !== undefined && !('branch' in widths()!), 'the width to be cleared');
  }],

  ['with the trace on, memory is logged for the host process and the page; off, nothing is', async () => {
    const config = vscode.workspace.getConfiguration('superwatch');
    const memory = () => api.testing!.traceLines().filter((l) => / memory /.test(l));
    try {
      await config.update('trace', true, vscode.ConfigurationTarget.Global);
      await vscode.commands.executeCommand('superwatch.open');
      await until(() => api.focused(), 'the panel to be focused');
      const before = memory().length;
      api.testing!.sampleMemory();
      await until(() => memory().slice(before).some((l) => / memory page heap=\d+\/\d+MB$/.test(l)), 'the page to report its heap');
      assert.ok(memory().slice(before).some((l) => / memory host rss=\d+MB heap=\d+\/\d+MB external=\d+MB arrayBuffers=\d+MB$/.test(l)));
    } finally {
      await config.update('trace', undefined, vscode.ConfigurationTarget.Global);
    }
    const off = memory().length;
    api.testing!.sampleMemory();
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(memory().length, off, 'no sampling with the trace off');
  }],

  ['the font size setting defaults to 14 and can be set to follow VS Code (null)', async () => {
    const config = vscode.workspace.getConfiguration('superwatch');
    assert.equal(config.inspect('fontSize')?.defaultValue, 14);
    assert.equal(config.get('fontSize'), 14);
    try {
      await config.update('fontSize', null, vscode.ConfigurationTarget.Global);
      assert.equal(vscode.workspace.getConfiguration('superwatch').get('fontSize'), null);
    } finally {
      await config.update('fontSize', undefined, vscode.ConfigurationTarget.Global);
    }
    assert.equal(vscode.workspace.getConfiguration('superwatch').get('fontSize'), 14);
  }],

  ['with the trace on, reads still work (the trace only observes)', async () => {
    const config = vscode.workspace.getConfiguration('superwatch');
    try {
      await config.update('trace', true, vscode.ConfigurationTarget.Global);
      const reads = api.testing!.counters()!.snapshotReads;
      await vscode.commands.executeCommand('superwatch.refresh');
      await until(() => api.testing!.counters()!.snapshotReads > reads, 'a traced snapshot read');
      assert.ok(api.state()?.snapshot, 'the snapshot is still there');
    } finally {
      await config.update('trace', undefined, vscode.ConfigurationTarget.Global);
    }
  }],

  ['real snapshots carry merged pull requests; without a hosted remote nothing is linked', async () => {
    type Checkout = { id: string; web: unknown; pullRequests: { state: string } };
    const snapshot = api.state()!.snapshot as unknown as { repositories: { id: string; checkouts: Checkout[] }[] };
    assert.ok(snapshot.repositories.length > 0);
    for (const repo of snapshot.repositories) {
      for (const checkout of repo.checkouts) {
        assert.ok(['exact', 'incomplete', 'unavailable'].includes(checkout.pullRequests.state), checkout.id);
        // The fixture repositories have no remotes: no hosted name, so no link.
        assert.equal(checkout.web, null, checkout.id);
        assert.equal(api.testing!.pullRequestLink(repo.id, checkout.id, 1), null);
      }
    }
  }],

  ['a selected commit reads its real author, message and changed files like git diff --numstat', async () => {
    // The root commit that recorded the twelve gitlinks, compared with its first parent.
    const oid = rev('HEAD');
    const checkoutId = '.#main';
    api.testing!.requestDetails('.', checkoutId, oid);
    await until(() => api.testing!.details()?.oid === oid && api.testing!.details()?.state !== 'pending', 'the commit details');
    const entry = api.testing!.details()!;
    assert.equal(entry.state, 'ready', entry.error?.message);
    const d = entry.details!;
    assert.equal(d.comparedTo, rev('HEAD^'));
    const git = (args: string[]) => execFileSync('git', args, { cwd: fixture, encoding: 'utf8', env: gitEnv });
    assert.equal(d.message, git(['log', '-1', '--format=%B', oid]).trimEnd());
    assert.equal(d.author.name, git(['log', '-1', '--format=%an', oid]).trim());
    const oracle = new Map(git(['diff', '--numstat', '--no-renames', '--histogram', '--no-textconv', 'HEAD^', oid])
      .trim().split('\n').filter(Boolean).map((line) => {
        const [add, del, path] = line.split('\t');
        return [path, [add === '-' ? null : Number(add), del === '-' ? null : Number(del)]] as const;
      }));
    assert.deepEqual(d.files.map((f) => f.path).sort(), [...oracle.keys()].sort());
    for (const file of d.files) {
      if (file.entry === 'submodule') {
        // Gitlinks are listed but not counted (Git reports them as one-line changes).
        assert.deepEqual([file.additions, file.deletions], [null, null], file.path);
      } else {
        assert.deepEqual([file.additions, file.deletions], oracle.get(file.path), file.path);
      }
    }
    assert.ok(d.files.some((f) => f.entry === 'submodule'), 'the recorded gitlinks are listed');
  }],

  ['a changed file opens a VS Code diff through the Git extension (git: URIs), with the committed contents on both sides', async () => {
    const oid = rev('HEAD');
    const d = api.testing!.details()!.details!;
    const file = d.files.find((f) => f.entry === 'file');
    assert.ok(file, 'the commit changes a regular file');
    const git = (args: string[]) => execFileSync('git', args, { cwd: fixture, encoding: 'utf8', env: gitEnv });
    assert.equal(await api.testing!.openFileDiff('.', '.#main', oid, '../../etc/passwd'), false, 'unlisted paths are refused');
    assert.equal(await api.testing!.openFileDiff('.', '.#main', oid, file.path), true);
    await until(() => vscode.window.tabGroups.activeTabGroup.activeTab?.input instanceof vscode.TabInputTextDiff, 'the diff tab');
    const input = vscode.window.tabGroups.activeTabGroup.activeTab!.input as vscode.TabInputTextDiff;
    // The Git extension knows this repository: its git: scheme is what gives the editor the
    // native toolbar (Open File) and what GitLens tracks. An absent side stays an empty document.
    assert.equal(input.modified.scheme, 'git');
    assert.equal(input.original.scheme, file.change === 'added' ? 'superwatch-git' : 'git');
    assert.equal(realpathSync(input.modified.fsPath), realpathSync(join(fixture, file.path)));
    const right = await vscode.workspace.openTextDocument(input.modified);
    assert.equal(right.getText(), git(['show', `${oid}:${file.path}`]));
    const left = await vscode.workspace.openTextDocument(input.original);
    assert.equal(left.getText(), file.change === 'added' ? '' : git(['show', `HEAD^:${file.path}`]));
    await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
    // A submodule has no git: document (the Git extension cannot resolve its pointer), so its
    // diff opens Superwatch's read-only side: the recorded commit as "Subproject commit <sha>".
    const submodule = d.files.find((f) => f.entry === 'submodule');
    assert.ok(submodule, 'the HEAD commit records a gitlink');
    assert.equal(await api.testing!.openFileDiff('.', '.#main', oid, submodule.path), true);
    await until(() => vscode.window.tabGroups.activeTabGroup.activeTab?.input instanceof vscode.TabInputTextDiff, 'the submodule diff tab');
    // ls-tree prints "160000 commit <sha>\t<path>" for a gitlink.
    const pointer = git(['ls-tree', oid, '--', submodule.path]).split(/\s+/)[2];
    const shown = vscode.window.tabGroups.activeTabGroup.activeTab!.input as vscode.TabInputTextDiff;
    assert.equal(shown.modified.scheme, 'superwatch-git');
    const doc = await vscode.workspace.openTextDocument(shown.modified);
    assert.equal(doc.getText(), `Subproject commit ${pointer}\n`);
    await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
  }],

  ['a repository the Git extension does not know falls back to the read-only superwatch-git diff', async () => {
    const oid = rev('HEAD');
    const file = api.testing!.details()!.details!.files.find((f) => f.entry === 'file')!;
    const git = (args: string[]) => execFileSync('git', args, { cwd: fixture, encoding: 'utf8', env: gitEnv });
    const extension = vscode.extensions.getExtension<{ getAPI(version: 1): { repositories: { rootUri: vscode.Uri }[] } }>('vscode.git')!;
    const known = () => extension.exports.getAPI(1).repositories.find((r) => realpathSync(r.rootUri.fsPath) === realpathSync(fixture));
    const repository = known();
    assert.ok(repository, 'the Git extension has the root open at first');
    await vscode.commands.executeCommand('git.close', repository);
    try {
      await until(() => known() === undefined, 'the Git extension to close the repository');
      assert.equal(await api.testing!.openFileDiff('.', '.#main', oid, file.path), true);
      await until(() => vscode.window.tabGroups.activeTabGroup.activeTab?.input instanceof vscode.TabInputTextDiff, 'the diff tab');
      const input = vscode.window.tabGroups.activeTabGroup.activeTab!.input as vscode.TabInputTextDiff;
      assert.equal(input.modified.scheme, 'superwatch-git');
      const right = await vscode.workspace.openTextDocument(input.modified);
      assert.equal(right.getText(), git(['show', `${oid}:${file.path}`]));
      await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
    } finally {
      await vscode.commands.executeCommand('git.openRepository', fixture);
      await until(() => known() !== undefined, 'the Git extension to reopen the repository');
    }
  }],

  ['a nested repository the Git extension never opened is not served by the repository around it', async () => {
    // tools/m11 is a repository of its own inside the root, which the Git extension left
    // out (it detects only a limited number of submodules). Asked for a file there, the
    // extension would answer with the root's history, so no git: document is offered.
    const nested = join(fixture, 'tools', 'm11');
    assert.ok(existsSync(join(nested, '.git')), 'the fixture has this nested repository');
    const extension = vscode.extensions.getExtension<{ getAPI(version: 1): { repositories: { rootUri: vscode.Uri }[]; getRepository(uri: vscode.Uri): { rootUri: vscode.Uri } | null } }>('vscode.git')!;
    const api = extension.exports.getAPI(1);
    assert.equal(api.repositories.some((r) => realpathSync(r.rootUri.fsPath) === realpathSync(nested)), false, 'it is not open in the Git extension');
    assert.equal(realpathSync(api.getRepository(vscode.Uri.file(nested))!.rootUri.fsPath), realpathSync(fixture),
      'the extension would answer with the repository around it');
    assert.equal(await gitSides(nested), null);
    assert.ok(await gitSides(fixture), 'the root repository itself is served');
  }],

  ['configure repository stores a policy and refreshes without touching the repository', async () => {
    const before = execFileSync('git', ['status', '--porcelain'], { cwd: fixture, encoding: 'utf8', env: gitEnv });
    await vscode.commands.executeCommand('superwatch.configureRepository', 'services/m01',
      { base: 'origin/main' });
    await api.waitForState((s) => s.snapshot !== null);
    const after = execFileSync('git', ['status', '--porcelain'], { cwd: fixture, encoding: 'utf8', env: gitEnv });
    assert.equal(after, before, 'no files written into the monitored repository');
    await vscode.commands.executeCommand('superwatch.configureRepository', 'services/m01', { reset: true });
  }],

  ['custom pages persist in workspace state across reopen, and Reset Views clears them', async () => {
    const statusBefore = execFileSync('git', ['status', '--porcelain'], { cwd: fixture, encoding: 'utf8', env: gitEnv });
    api.testing!.applyPage({ type: 'addPage', id: 'page:persist', page: {
      name: 'Persisted', layout: 'wall', sources: [{ repo: 'services/m01', worktree: null }],
      sections: { status: true, graph: true, pointer: true }, mode: 'recent', recentCount: 10, pointerRadius: 5, pinned: false,
    } });
    assert.equal(api.activePage(), 'page:persist');
    await vscode.commands.executeCommand('superwatch.open');
    await until(activeIsPanel, 'the panel to be active');
    await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
    await until(() => !api.sessionOpen(), 'the session to close');
    await vscode.commands.executeCommand('superwatch.open');
    await api.waitForState((s) => s.snapshot !== null);
    assert.ok(api.testing!.pages()!.tabs.some((t) => t.label === 'Persisted'), 'custom page restored');
    assert.equal(api.activePage(), 'page:persist', 'last page restored');
    assert.equal(existsSync(join(fixture, '.vscode')), false, 'nothing written into the monitored repository');
    assert.equal(execFileSync('git', ['status', '--porcelain'], { cwd: fixture, encoding: 'utf8', env: gitEnv }), statusBefore);
    assert.equal(await vscode.commands.executeCommand('superwatch.resetViews', true), true);
    assert.deepEqual(api.testing!.pages()!.tabs.map((t) => t.id), ['overview', 'all-wall']);
    await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
    await until(() => !api.sessionOpen(), 'the session to close again');
    await vscode.commands.executeCommand('superwatch.open');
    await api.waitForState((s) => s.snapshot !== null);
    assert.deepEqual(api.testing!.pages()!.tabs.map((t) => t.id), ['overview', 'all-wall'], 'reset persisted');
  }],

  ['closing the panel disposes the session and engine; reopening starts fresh', async () => {
    // Counts are relative: earlier cases also open and close panels.
    const panelsBefore = api.panelsCreated();
    const disposedBefore = api.enginesDisposed();
    await vscode.commands.executeCommand('superwatch.open');
    await until(activeIsPanel, 'the panel to be active');
    await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
    await until(() => !api.sessionOpen(), 'the session to close');
    await until(() => api.enginesDisposed() === disposedBefore + 1, 'the engine to be disposed');
    assert.equal(await vscode.commands.executeCommand('superwatch.open'), true);
    assert.equal(api.panelsCreated(), panelsBefore + 1, 'one new panel, no accumulation');
    const state = await api.waitForState((s) => s.snapshot !== null);
    assert.equal(state.rootPath, fixture, 'root restored from workspace state');
    await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
    await until(() => api.enginesDisposed() === disposedBefore + 2, 'the second engine to be disposed');
  }],

  ['a panel VS Code restores after a reload is taken over; a second one is closed', async () => {
    assert.equal(api.sessionOpen(), false);
    const panelsBefore = api.panelsCreated();
    const acceptedBefore = api.acceptedMessages();
    const replacedBefore = api.testing!.panelsReplaced();
    // What the serializer receives: a bare panel of our view type, with no content
    // (created with retainContextWhenHidden, as current versions create it).
    const restored = vscode.window.createWebviewPanel('superwatch.dashboard', 'Superwatch', vscode.ViewColumn.Active,
      { retainContextWhenHidden: true });
    let restoredClosed = false;
    restored.onDidDispose(() => { restoredClosed = true; });
    await api.testing!.restorePanel(restored);
    assert.equal(api.sessionOpen(), true);
    assert.equal(api.panelsCreated(), panelsBefore + 1);
    assert.equal(restoredClosed, false, 'a panel that already keeps its page is taken over as it is');
    assert.equal(api.testing!.panelsReplaced(), replacedBefore);
    assert.equal(api.testing!.panelRetains(), true);
    await until(() => api.acceptedMessages() > acceptedBefore, 'the restored page to load and send ready', 60_000);
    const state = await api.waitForState((s) => s.snapshot !== null);
    assert.equal(state.rootPath, fixture);
    let extraClosed = false;
    const extra = vscode.window.createWebviewPanel('superwatch.dashboard', 'Superwatch', vscode.ViewColumn.Active, {});
    extra.onDidDispose(() => { extraClosed = true; });
    await api.testing!.restorePanel(extra);
    assert.equal(extraClosed, true, 'only one Superwatch panel');
    assert.equal(api.panelsCreated(), panelsBefore + 1);
    const disposedBefore = api.enginesDisposed();
    restored.dispose();
    await until(() => api.enginesDisposed() === disposedBefore + 1, 'the engine to be disposed');
  }],

  ['a restored panel from before retainContextWhenHidden is replaced in place, stays pinned, and no longer reloads', async () => {
    assert.equal(api.sessionOpen(), false);
    const replacedBefore = api.testing!.panelsReplaced();
    // An old panel: created without retainContextWhenHidden, pinned, in the second group.
    const old = vscode.window.createWebviewPanel('superwatch.dashboard', 'Superwatch', vscode.ViewColumn.Two, {});
    await vscode.commands.executeCommand('workbench.action.pinEditor');
    let oldClosed = false;
    old.onDidDispose(() => { oldClosed = true; });
    const accepted = api.acceptedMessages();
    await api.testing!.restorePanel(old);
    assert.equal(oldClosed, true, 'the old panel is closed');
    assert.equal(api.testing!.panelsReplaced(), replacedBefore + 1);
    assert.equal(api.testing!.panelRetains(), true, 'its replacement keeps its page while hidden');
    const tab = () => vscode.window.tabGroups.all.flatMap((g) => g.tabs.map((t) => ({ t, column: g.viewColumn })))
      .find(({ t }) => t.input instanceof vscode.TabInputWebview && t.input.viewType.endsWith('superwatch.dashboard'));
    await until(() => tab()?.t.isPinned === true, 'the replacement to be pinned again');
    assert.equal(tab()!.column, vscode.ViewColumn.Two, 'in the same place');
    await until(() => api.acceptedMessages() > accepted, 'the new page to load', 60_000);
    await api.waitForState((s) => s.snapshot !== null);
    // Traced: open a file over it and come back; the page is not loaded again.
    const config = vscode.workspace.getConfiguration('superwatch');
    const loads = () => api.testing!.traceLines().filter((l) => / page loaded$/.test(l)).length;
    try {
      await config.update('trace', true, vscode.ConfigurationTarget.Global);
      await new Promise((resolve) => setTimeout(resolve, 300));
      const before = loads();
      const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(path.join(fixture, '.gitmodules')));
      await vscode.window.showTextDocument(doc, { viewColumn: vscode.ViewColumn.Two, preview: true });
      await new Promise((resolve) => setTimeout(resolve, 500));
      await vscode.commands.executeCommand('superwatch.open');
      await new Promise((resolve) => setTimeout(resolve, 800));
      assert.equal(loads() - before, 0, 'no page reload after coming back');
    } finally {
      await config.update('trace', undefined, vscode.ConfigurationTarget.Global);
      const opened = vscode.window.tabGroups.all.flatMap((g) => g.tabs)
        .filter((t) => t.input instanceof vscode.TabInputText && t.input.uri.fsPath.endsWith('.gitmodules'));
      await vscode.window.tabGroups.close(opened);
    }
    const disposedBefore = api.enginesDisposed();
    api.testing!.closePanel();
    await until(() => api.enginesDisposed() === disposedBefore + 1, 'the engine to be disposed');
  }],
];
