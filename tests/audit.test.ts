// Supplementary static audit of production surfaces and the shipped package, plus the
// hostile-input boundaries in one place. Runtime byte manifests (test-extension.mjs,
// smoke-package.mjs) are the primary read-only evidence.
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { test } from 'node:test';
// @ts-expect-error plain .mjs build script
import { readZip } from '../scripts/zip.mjs';
import { decodeResponse } from '../src/backend/decode';
import { validateAction } from '../src/messages';
import { initialViews, reducePages, visibleHistoryKeys } from '../src/pages/model';
import { applyImport, parseImport } from '../src/pages/transfer';
import { twelveRepositories } from './ui/fixtures';

const root = join(import.meta.dir, '..');
const files = (dir: string, ext: RegExp): string[] => readdirSync(dir).flatMap((name) => {
  const full = join(dir, name);
  return statSync(full).isDirectory() ? files(full, ext) : ext.test(name) ? [full] : [];
});
const production = [
  ...files(join(root, 'src'), /\.ts$/), ...files(join(root, 'webview'), /\.(ts|css)$/),
  ...files(join(root, 'native/core/src'), /\.rs$/), ...files(join(root, 'native/addon/src'), /\.rs$/),
];

const FORBIDDEN: [RegExp, string][] = [
  [/child_process|\bexecSync\b|\bspawnSync\b|\bexecFile\b|Command::new|std::process/, 'process execution'],
  [/\bfetch\(|XMLHttpRequest|WebSocket|node:https?\b|['"]https?['"]|TcpStream|reqwest|hyper::/, 'network access'],
  [/git (fetch|push|pull|submodule|commit|reset|checkout|clone)\b/, 'Git command'],
  [/vsce publish|ovsx publish|publisher-token|VSCE_PAT/, 'publishing'],
  [/\/Users\/|\/home\/[a-z]/, 'personal path'],
  [/source\s+~|\.zshrc|\.envrc|direnv/, 'shell sourcing'],
  // Read-only diffs of committed objects were added on request (2026-11-17), and merged
  // pull requests read from local commit subjects (2026-11-18). Third-party hosting
  // clients and the gh CLI remain excluded.
  [/octokit|\bgh pr\b/i, 'excluded hosting client'],
];

/** Reviewed exceptions: file, rule and why the match is not the forbidden behaviour. */
const EXCEPTIONS: { file: string; why: string; reason: string }[] = [
  { file: 'native/core/src/pulls.rs', why: 'network access',
    reason: 'parses remote URL scheme names ("https", "http") as text; no I/O' },
  // Open pull requests from GitHub, requested 2026-11-18: off by default, read-only.
  { file: 'src/github.ts', why: 'network access',
    reason: 'the opt-in network calls: a read-only GraphQL query and read-only GETs of workflow runs, both to api.github.com (tested below)' },
];
const excepted = (file: string, why: string) => EXCEPTIONS.some((e) => e.file === file && e.why === why);

test('production host, webview, core and addon sources have no forbidden runtime paths', () => {
  assert.ok(production.length > 30, `audited ${production.length} files`);
  const hits: string[] = [];
  for (const file of production) {
    const text = readFileSync(file, 'utf8');
    const name = relative(root, file);
    for (const [pattern, why] of FORBIDDEN) {
      if (pattern.test(text) && !excepted(name, why)) hits.push(`${name}: ${why} (${pattern})`);
    }
  }
  assert.deepEqual(hits, []);
});

test('the GitHub module is the only network path: off by default, read-only, one fixed origin, no stored token', () => {
  const text = readFileSync(join(root, 'src/github.ts'), 'utf8');
  // Two reviewed calls (2026-12-15): the GraphQL query (POST) and the workflow-runs read (GET).
  assert.equal(text.match(/\bfetch\(/g)?.length, 2, 'exactly two fetch calls');
  assert.match(text, /fetch\(GITHUB_GRAPHQL,/);
  assert.match(text, /export const GITHUB_GRAPHQL = 'https:\/\/api\.github\.com\/graphql';/);
  assert.match(text, /export const GITHUB_REST = 'https:\/\/api\.github\.com';/);
  assert.match(text, /await fetch\(url, \{\s*method: 'GET',/, 'the second call is a GET');
  assert.match(text, /if \(!url\.startsWith\(`\$\{GITHUB_REST\}\/repos\/`\)\)/, 'the GET only goes to the fixed REST origin');
  assert.equal(text.match(/redirect: 'error'/g)?.length, 2, 'redirects are not followed, in either call');
  assert.doesNotMatch(text, /method: '(?!GET'|POST')/, 'no method but a read-only GET and the GraphQL POST');
  assert.doesNotMatch(text, /\bmutation\b|globalState|workspaceState|secrets|console\.|from 'vscode'/);
  assert.match(text, /if \(!this\.deps\.enabled\(\)\)/, 'every check asks whether the setting is on');
  const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  assert.equal(manifest.contributes.configuration.properties['superwatch.github.pullRequests'].default, false);
  const host = readFileSync(join(root, 'src/extension.ts'), 'utf8');
  assert.match(host, /get<boolean>\(GITHUB_SETTING\) === true/, 'only an explicit true turns it on');
  // Sign-in prompts only on the user's request; otherwise silent.
  assert.match(host, /interactive \? \{ createIfNone: true \} : \{ silent: true \}/);
  assert.equal(host.match(/vscode\.authentication\./g)?.length, 1);
  for (const file of production.filter((f) => !f.endsWith('src/github.ts') && !f.endsWith('src/extension.ts'))) {
    assert.doesNotMatch(readFileSync(file, 'utf8'), /vscode\.authentication|api\.github\.com|accessToken/, relative(root, file));
  }
});

test('the URL parser that is excepted from the network rule performs no I/O', () => {
  const text = readFileSync(join(root, 'native/core/src/pulls.rs'), 'utf8');
  assert.doesNotMatch(text, /std::(net|fs|io)|tokio|reqwest|hyper|ureq|TcpStream/);
});

// The package of the version in package.json (so a version bump does not audit a stale file).
const vsix = join(root, 'artifacts', `superwatch-${JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version}-darwin-arm64.vsix`);
test('the shipped package contains no forbidden runtime paths either', { skip: !existsSync(vsix) }, () => {
  const zip = readZip(readFileSync(vsix));
  const hits: string[] = [];
  for (const name of zip.names.filter((n: string) => /\.(js|json|css)$/.test(n))) {
    const text = zip.read(name).toString('utf8');
    for (const [pattern, why] of FORBIDDEN) {
      // The compiled GitHub module carries its reviewed network exception.
      if (pattern.test(text) && !(name === 'extension/out/github.js' && why === 'network access')) hits.push(`${name}: ${why}`);
    }
  }
  assert.deepEqual(hits, []);
  const manifest = JSON.parse(zip.read('extension/package.json').toString('utf8'));
  assert.equal(manifest.private, true);
  assertReviewedCommands(manifest, 'the VSIX');
});

/** Every contributed command, reviewed: the commit menu ones only copy, compare, diff,
 * pin or open Source Control (decided 2026-11-18); nothing writes to a repository. The
 * exception is the Overview worktree menu (requested 2026-11-22): the only write commands.
 * Each opens a modal naming uncommitted files and unmerged commits, and runs through the
 * Git extension's own API (src/gitext.ts); Superwatch itself never runs git for them. */
const CONFIRMED_WRITES = ['superwatch.commit.deleteBranch', 'superwatch.worktree.delete', 'superwatch.worktree.deleteWithBranch'];
const REVIEWED_COMMANDS = ['open', 'refresh', 'selectRoot', 'selectRevision', 'configureRepository', 'previousPage', 'nextPage',
  'goToPage', 'openRepository', 'exportPages', 'importPages', 'resetViews', 'commit.copyHash', 'commit.copySubject', 'commit.copyBranchName',
  'commit.selectForCompare', 'commit.compare',
  'commit.compareWithSelected', 'commit.diffWithWorkingTree', 'commit.pin', 'working.openAllChanges', 'openSourceControl',
  'worktree.delete', 'worktree.deleteWithBranch', 'commit.deleteBranch',
  // Right-click on a page tab (requested 2026-12-23): closes repository tabs, nothing else.
  'tab.close', 'tab.closeOthers', 'tab.closeAll',
  // Read-only: the merge base of a branch and a chosen base, then the diff (nothing is written).
  'checkout.compareWithBase', 'checkout.compareWithBranch']
  .map((c) => `superwatch.${c}`).sort();
const WRITE_VERBS = /checkout|reset|rebase|merge|stash|revert|cherry|amend|drop|push|pull|fetch|clean|discard|stage|create|delete|tag|branch/i;

function assertReviewedCommands(manifest: { contributes: { commands: { command: string }[] } }, where: string): void {
  const ids = manifest.contributes.commands.map((c) => c.command).sort();
  assert.deepEqual(ids, REVIEWED_COMMANDS, `${where}: only reviewed commands`);
  // The commands that act on a commit or a working tree must not name a write.
  const gitFacing = ids.filter((id) => /^superwatch\.(commit|working)\./.test(id));
  assert.ok(gitFacing.length > 0);
  // The only write commands are the confirmed deletions.
  assert.deepEqual(ids.filter((id) => CONFIRMED_WRITES.includes(id)), CONFIRMED_WRITES);
  // Copy commands write only the clipboard, so a branch name they copy is not a write.
  const writes = gitFacing.filter((id) => !/^superwatch\.commit\.copy/.test(id) && !CONFIRMED_WRITES.includes(id));
  assert.deepEqual(writes.filter((id) => WRITE_VERBS.test(id.replace(/^superwatch\.(commit|working)\./, ''))), [],
    `${where}: no write commands`);
}

test('the source manifest contributes only reviewed, read-only commands', () => {
  assertReviewedCommands(JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')), 'package.json');
});

const context = { snapshot: twelveRepositories() };
const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
const page = (sources: unknown[]) => ({ format: 'superwatch-pages', version: 1, pages: [{ id: 'a', name: '<script>x</script>',
  layout: 'wall', sources, sections: { status: true, graph: true, pointer: true }, mode: 'recent', recentCount: 10,
  pointerRadius: 5, pinned: false }] });

test('imported paths cannot escape and unregistered sources never reach a native query', () => {
  for (const repo of ['../../etc', '/etc/passwd', 'C:/Windows', 'a\\b']) {
    assert.throws(() => parseImport(encode(page([{ repo, worktree: null }]))), new RegExp('repo'));
  }
  assert.throws(() => parseImport(encode(page([{ repo: 'services/m01', worktree: '../../home' }]))), /worktree/);
  const document = parseImport(encode(page([{ repo: 'not/registered', worktree: null }, { repo: 'services/m02', worktree: 'not-registered' }])));
  const views = applyImport(initialViews(), document, new Map(), () => 'page:imported');
  const selected = reducePages(views, { type: 'select', pageId: 'page:imported' }, context);
  assert.deepEqual(visibleHistoryKeys(selected, context), [], 'only registered checkouts become history requests');
  assert.equal(views.pages[0].name, '<script>x</script>', 'names stay data');
});

test('browser messages cannot smuggle commands, URIs, paths or stale generations', () => {
  const messageContext = { generation: 3, pages: new Set(['overview', 'all-wall']), customPages: new Set<string>(),
    checkouts: new Map([['services/m01', new Set(['services/m01#main'])]]) };
  for (const message of [
    { type: 'requestCommand', command: 'command:workbench.action.terminal.new' },
    { type: 'requestCommand', command: 'exportPages', uri: 'file:///etc/passwd' },
    { type: 'openRepository', repoId: '/etc', checkoutId: null },
    { type: 'openRepository', repoId: 'services/m01', checkoutId: 'services/m01#main', path: '/tmp' },
    { type: 'registerRoot', path: '/' },
  ]) assert.equal(validateAction(message, messageContext).kind, 'rejected', JSON.stringify(message));
  assert.equal(validateAction({ type: 'requestWorkingChanges', repoId: 'services/m01', checkoutId: 'services/m01#main',
    generation: 2 }, messageContext).kind, 'stale');
});

test('malformed native responses are rejected before use', () => {
  const options = { hashLengths: [40, 64] };
  for (const json of ['{', '{"version":1}', JSON.stringify({ version: 1, requestId: 'q', generation: 1, ok: true, op: 'snapshot',
    data: { ...twelveRepositories(), localOnly: false } })]) {
    assert.throws(() => decodeResponse(json, options));
  }
});

test('the panel can be restored after a reload: activation event and serializer', () => {
  const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  assert.ok(manifest.activationEvents.includes('onWebviewPanel:superwatch.dashboard'));
  const host = readFileSync(join(root, 'src/extension.ts'), 'utf8');
  assert.match(host, /registerWebviewPanelSerializer\(DashboardPanel\.viewType,/);
});

test('the Activity Bar opens the dashboard: a view with a welcome button and its own icon', () => {
  const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  const [container] = manifest.contributes.viewsContainers.activitybar;
  const [view] = manifest.contributes.views[container.id];
  const welcome = manifest.contributes.viewsWelcome.find((w: { view: string }) => w.view === view.id);
  assert.match(welcome.contents, /\(command:superwatch\.open\)/);
  assert.match(readFileSync(join(root, container.icon), 'utf8'), /<svg/);
  assert.ok(readFileSync(join(root, 'src/extension.ts'), 'utf8').includes(`registerTreeDataProvider<vscode.TreeItem>('${view.id}'`));
});
