import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MAX_MESSAGE_CHARS, validateAction, type MessageContext } from '../src/messages';
import { dashboardHtml } from '../src/webview-html';

const context: MessageContext = {
  generation: 4,
  pages: new Set(['overview', 'all-wall', 'repo:core', 'page:custom']),
  customPages: new Set(['page:custom']),
  checkouts: new Map([['root', new Set(['root-main'])], ['core', new Set(['core-main', 'core-wt'])]]),
};

const accepted = (message: unknown) => {
  const result = validateAction(message, context);
  assert.equal(result.kind, 'action', JSON.stringify(result));
  return result;
};
const rejected = (message: unknown, pattern: RegExp) => {
  const result = validateAction(message, context);
  assert.equal(result.kind, 'rejected', JSON.stringify(message));
  assert.match(result.kind === 'rejected' ? result.reason : '', pattern);
};

test('every browser action discriminant is accepted with valid, known IDs', () => {
  for (const message of [
    { type: 'ready' },
    { type: 'selectPage', pageId: 'all-wall' },
    { type: 'openRepository', repoId: 'core', checkoutId: 'core-wt' },
    { type: 'closePage', pageId: 'repo:core' },
    { type: 'pinPage', pageId: 'repo:core', pinned: true },
    { type: 'reorderPage', pageId: 'repo:core', index: 1 },
    { type: 'setGraphMode', pageId: 'repo:core', repoId: 'core', checkoutId: 'core-main', mode: 'pointer' },
    { type: 'setCount', pageId: 'repo:core', repoId: 'core', checkoutId: 'core-main', count: 40 },
    { type: 'requestNewPage' },
    { type: 'requestEditPage', pageId: 'page:custom' },
    { type: 'renamePage', pageId: 'page:custom' },
    { type: 'deleteCustomPage', pageId: 'page:custom' },
    { type: 'requestRefresh' },
    { type: 'requestLoadMore', pageId: 'repo:core', repoId: 'core', checkoutId: 'core-main', mode: 'recent', generation: 4 },
    { type: 'saveScroll', pageId: 'overview', top: 120, left: 0 },
    { type: 'requestCommand', command: 'exportPages' },
    { type: 'requestCommand', command: 'goToPage' },
    { type: 'requestCommitDetails', repoId: 'core', checkoutId: 'core-wt', oid: 'a'.repeat(40), generation: 4 },
    { type: 'requestCommitDetails', repoId: 'core', checkoutId: 'core-main', oid: 'b'.repeat(64), generation: 4 },
    { type: 'openFileDiff', repoId: 'core', checkoutId: 'core-main', oid: 'a'.repeat(40), path: 'src/名前.rs' },
    { type: 'openPullRequest', repoId: 'core', checkoutId: 'core-main', number: 82 },
    { type: 'openRun', repoId: 'core', checkoutId: 'core-main', runId: 24681357911 },
    { type: 'openRuns', repoId: 'core', checkoutId: 'core-main' },
    { type: 'openRepositoryOnHost', repoId: 'core', checkoutId: 'core-main' },
    { type: 'openAllChanges', repoId: 'core', checkoutId: 'core-main', oid: 'a'.repeat(40) },
    { type: 'requestGitHubSignIn' },
    { type: 'openGitHubSetting' },
    { type: 'requestEditGroups' },
    { type: 'requestColumns' },
    { type: 'orderGroups', names: ['service', 'core'] },
    { type: 'orderMembers', section: 'group:service', ids: ['core-main'] },
    { type: 'setGroupBy', pageId: 'overview', groupBy: 'groups' },
    { type: 'setGroupBy', pageId: 'overview', groupBy: 'feature' },
    { type: 'setWallLayout', pageId: 'all-wall', columns: 3, height: 'large' },
  ]) accepted(message);
});

test('unknown discriminants, extra keys and smuggled paths, URLs or requests are rejected', () => {
  rejected({ type: 'runCommand', command: 'workbench.action.terminal.new' }, /type/);
  rejected({ type: 'requestCommand', command: 'workbench.action.terminal.new' }, /command/);
  rejected({ type: 'requestCommand', command: 'importPages', path: '/etc/passwd' }, /unknown field path/);
  rejected({ type: 'requestRefresh', url: 'https://evil.example' }, /unknown field url/);
  rejected({ type: 'requestRefresh', request: { op: 'registerRoot', path: '/' } }, /unknown field request/);
  rejected({ type: 'saveCustomPage', pageId: null, name: 'x', members: [] }, /type/);
  rejected({ type: 'renamePage', pageId: 'page:custom', name: '<b>x</b>' }, /unknown field name/);
  rejected({ type: 'deleteCustomPage', pageId: 'overview' }, /custom page/);
  rejected({ type: 'requestEditPage', pageId: 'repo:core' }, /custom page/);
  rejected({ type: 'openRepository', repoId: 'core', checkoutId: 'core-main', __proto__: { polluted: true }, polluted: 1 },
    /unknown field/);
  rejected('ready', /object/);
  rejected(null, /object/);
});

test('IDs must refer to objects in the current snapshot and page registry', () => {
  rejected({ type: 'openRepository', repoId: '../../etc', checkoutId: null }, /repoId/);
  rejected({ type: 'openRepository', repoId: 'core', checkoutId: 'root-main' }, /checkoutId/);
  rejected({ type: 'selectPage', pageId: 'repo:ghost' }, /pageId/);
  rejected({ type: 'setGraphMode', pageId: 'repo:core', repoId: 'core', checkoutId: 'core-main', mode: 'all' }, /mode/);
});

test('counts and numbers are bounded safe integers', () => {
  // 0 is a valid pointer radius; the page reducer applies per-mode bounds.
  for (const count of [2001, 1.5, -1, Number.NaN, '20']) {
    rejected({ type: 'setCount', pageId: 'repo:core', repoId: 'core', checkoutId: 'core-main', count }, /count/);
  }
  rejected({ type: 'reorderPage', pageId: 'repo:core', index: 99 }, /index/);
  rejected({ type: 'saveScroll', pageId: 'overview', top: -5, left: 0 }, /top/);
});

test('commit-detail requests need a full object ID of a known checkout', () => {
  const base = { type: 'requestCommitDetails', repoId: 'core', checkoutId: 'core-main', generation: 4 };
  for (const oid of ['HEAD', 'a'.repeat(39), 'A'.repeat(40), `${'a'.repeat(40)}\n`, '../../etc/passwd', 7]) {
    rejected({ ...base, oid }, /oid/);
  }
  rejected({ ...base, oid: 'a'.repeat(40), checkoutId: 'root-main' }, /checkoutId/);
  rejected({ ...base, oid: 'a'.repeat(40), path: '/tmp' }, /unknown field/);
  assert.equal(validateAction({ ...base, oid: 'a'.repeat(40), generation: 3 }, context).kind, 'stale');
});

test('diff requests need a known checkout, a full object ID and a bounded path', () => {
  const base = { type: 'openFileDiff', repoId: 'core', checkoutId: 'core-main', oid: 'a'.repeat(40) };
  rejected({ ...base, path: '' }, /path/);
  rejected({ ...base, path: 'a\u0000b' }, /path/);
  rejected({ ...base, path: 'x'.repeat(20_000) }, /path|too large/);
  rejected({ ...base, path: 7 }, /path/);
  rejected({ ...base, oid: 'HEAD', path: 'a' }, /oid/);
  rejected({ ...base, checkoutId: 'root-main', path: 'a' }, /checkoutId/);
  rejected({ ...base, path: 'a', command: 'vscode.open' }, /unknown field/);
});

test('load more from an older generation is accepted: the coordinator reads it again under the current one', () => {
  const result = validateAction(
    { type: 'requestLoadMore', pageId: 'repo:core', repoId: 'core', checkoutId: 'core-main', mode: 'recent', generation: 3 },
    context,
  );
  assert.equal(result.kind, 'action');
  assert.equal(result.kind === 'action' && result.action.type === 'requestLoadMore' ? result.action.generation : -1, 3);
});

test('other stale generations are still ignored, not applied', () => {
  const result = validateAction(
    { type: 'requestWorkingChanges', repoId: 'core', checkoutId: 'core-main', generation: 3 },
    context,
  );
  assert.equal(result.kind, 'stale');
});

test('oversized messages are refused', () => {
  rejected({ type: 'selectPage', pageId: 'x'.repeat(MAX_MESSAGE_CHARS) }, /too large/);
  rejected({ type: 'selectPage', pageId: 'x'.repeat(600) }, /pageId/);
});

test('the webview document has a strict CSP, one nonce script and no inline handlers or remote resources', () => {
  const html = dashboardHtml({
    nonce: 'abc123', cspSource: 'vscode-webview://resource',
    scriptUri: 'vscode-webview://resource/media/main.js', styleUri: 'vscode-webview://resource/media/styles.css',
  });
  const csp = /http-equiv="Content-Security-Policy" content="([^"]+)"/.exec(html)?.[1] ?? '';
  assert.match(csp, /^default-src 'none';/);
  assert.match(csp, /script-src 'nonce-abc123'/);
  assert.doesNotMatch(csp, /unsafe-inline|unsafe-eval|https?:/);
  assert.equal(html.match(/<script\b/g)?.length, 1);
  assert.match(html, /<script nonce="abc123" src="vscode-webview:\/\/resource\/media\/main.js"><\/script>/);
  assert.match(html, /<link rel="stylesheet" href="vscode-webview:\/\/resource\/media\/styles.css">/);
  assert.doesNotMatch(html, /\son[a-z]+\s*=/i, 'no inline event handlers');
  assert.doesNotMatch(html, /https?:\/\//, 'no remote resources');
  assert.doesNotMatch(html, /command:/, 'no command URIs');
  assert.doesNotMatch(html, /<style|style=/, 'no inline styles');
});

test('pull request links send only a bounded number for a known checkout, never a URL', () => {
  const base = { type: 'openPullRequest', repoId: 'core', checkoutId: 'core-main' };
  for (const number of [0, -1, 1.5, '82', 1e16, null]) rejected({ ...base, number }, /number/);
  rejected({ ...base, checkoutId: 'root-main', number: 1 }, /checkoutId/);
  rejected({ ...base, number: 1, url: 'https://evil.example/x' }, /unknown field/);
});

test('a workflow run is opened by its number for a known checkout, never by URL', () => {
  const base = { type: 'openRun', repoId: 'core', checkoutId: 'core-main' };
  for (const runId of [0, -1, 1.5, '9', 1e16, null]) rejected({ ...base, runId }, /runId/);
  rejected({ ...base, checkoutId: 'root-main', runId: 1 }, /checkoutId/);
  rejected({ ...base, runId: 1, url: 'https://evil.example/x' }, /unknown field/);
});

test('the page of a branch\'s runs is requested by checkout only, never by URL', () => {
  const base = { type: 'openRuns', repoId: 'core', checkoutId: 'core-main' };
  rejected({ ...base, checkoutId: 'root-main' }, /checkoutId/);
  rejected({ ...base, url: 'https://evil.example/x' }, /unknown field/);
  rejected({ ...base, runId: 1 }, /unknown field/);
});

test('the hosted repository link is requested by checkout only, never by URL', () => {
  const base = { type: 'openRepositoryOnHost', repoId: 'core', checkoutId: 'core-main' };
  rejected({ ...base, checkoutId: 'root-main' }, /checkoutId/);
  rejected({ ...base, url: 'https://evil.example/x' }, /unknown field/);
});

test('wall layout requests are bounded', () => {
  const base = { type: 'setWallLayout', pageId: 'all-wall' };
  rejected({ ...base, columns: 7, height: 'small' }, /columns/);
  rejected({ ...base, columns: 1.5, height: 'small' }, /columns/);
  rejected({ ...base, columns: 2, height: 'huge' }, /height/);
  rejected({ ...base, pageId: 'page:nope', columns: 2, height: 'small' }, /pageId/);
});

test('group-by is one of three values', () => {
  rejected({ type: 'setGroupBy', pageId: 'overview', groupBy: 'folders' }, /groupBy/);
  rejected({ type: 'requestEditGroups', name: 'x' }, /unknown field/);
});

test('order requests are bounded lists for a known kind of section', () => {
  rejected({ type: 'orderGroups', names: ['a b'] }, /names/);
  rejected({ type: 'orderGroups', names: 'service' }, /names/);
  rejected({ type: 'orderMembers', section: 'tree', ids: [] }, /section/);
  rejected({ type: 'orderMembers', section: 'other', ids: [''] }, /ids/);
  rejected({ type: 'orderMembers', section: 'other', ids: Array.from({ length: 1001 }, (_, i) => `c${i}`) }, /ids/);
});

test('open all changes needs a known checkout and a full object ID', () => {
  const base = { type: 'openAllChanges', repoId: 'core', checkoutId: 'core-main' };
  rejected({ ...base, oid: 'HEAD' }, /oid/);
  rejected({ ...base, oid: 'A'.repeat(40) }, /oid/);
  rejected({ ...base, checkoutId: 'root-main', oid: 'a'.repeat(40) }, /checkoutId/);
  rejected({ ...base, oid: 'a'.repeat(40), command: 'vscode.open' }, /unknown field/);
});

test('uncommitted changes: a known checkout, the current generation, and a bounded path the host checks again', () => {
  accepted({ type: 'requestWorkingChanges', repoId: 'core', checkoutId: 'core-wt', generation: 4 });
  assert.equal(validateAction({ type: 'requestWorkingChanges', repoId: 'core', checkoutId: 'core-main', generation: 3 }, context).kind, 'stale');
  rejected({ type: 'requestWorkingChanges', repoId: 'core', checkoutId: 'root-main', generation: 4 }, /checkoutId/);
  accepted({ type: 'openWorkingDiff', repoId: 'core', checkoutId: 'core-main', path: 'src/a.ts' });
  rejected({ type: 'openWorkingDiff', repoId: 'core', checkoutId: 'core-main', path: '' }, /path/);
  rejected({ type: 'openWorkingDiff', repoId: 'core', checkoutId: 'core-main', path: 'a\0b' }, /path/);
  rejected({ type: 'openWorkingDiff', repoId: 'core', checkoutId: 'core-main', path: 'x'.repeat(16_385) }, /path/);
  accepted({ type: 'openWorkingChanges', repoId: 'core', checkoutId: 'core-main' });
  rejected({ type: 'openWorkingChanges', repoId: 'core', checkoutId: 'core-main', path: 'a' }, /unknown field/);
});

test('a column width is an Overview column and null or 40 to 800 whole pixels', () => {
  accepted({ type: 'setColumnWidth', column: 'branch', width: 120 });
  accepted({ type: 'setColumnWidth', column: 'repository', width: null });
  rejected({ type: 'setColumnWidth', column: 'nope', width: 120 }, /column/);
  rejected({ type: 'setColumnWidth', column: 'branch', width: 20 }, /width/);
  rejected({ type: 'setColumnWidth', column: 'branch', width: '120' }, /width/);
  rejected({ type: 'setColumnWidth', column: 'branch' }, /missing width/);
});

test('a memory report is two whole byte counts, nothing else', () => {
  accepted({ type: 'memoryReport', used: 23_068_672, total: 31_457_280 });
  rejected({ type: 'memoryReport', used: -1, total: 1 }, /used/);
  rejected({ type: 'memoryReport', used: 1.5, total: 1 }, /used/);
  rejected({ type: 'memoryReport', used: 1, total: 2 ** 41 }, /total/);
  rejected({ type: 'memoryReport', used: 1, total: 1, note: 'x' }, /unknown field/);
});

test('a keyboard shortcut runs only the listed commit commands, on a known checkout and a full object ID', () => {
  const oid = 'a'.repeat(40);
  for (const command of ['copyHash', 'copySubject', 'selectForCompare', 'compareWithSelected', 'diffWithWorkingTree', 'pin']) {
    accepted({ type: 'runCommitCommand', command, repoId: 'core', checkoutId: 'core-main', oid });
  }
  rejected({ type: 'runCommitCommand', command: 'deleteEverything', repoId: 'core', checkoutId: 'core-main', oid }, /not a commit command/);
  rejected({ type: 'runCommitCommand', command: 'pin', repoId: 'core', checkoutId: 'core-main', oid: 'short' }, /full lowercase/);
  rejected({ type: 'runCommitCommand', command: 'pin', repoId: 'core', checkoutId: 'nope', oid }, /does not belong/);
  rejected({ type: 'runCommitCommand', command: 'pin', repoId: 'core', checkoutId: 'core-main', oid, extra: 1 }, /unknown field/);
});

test('a column order is every Overview column once', () => {
  const columns = ['branch', 'status', 'upstream', 'base', 'pointer', 'ci', 'openPr', 'pr', 'updated'];
  accepted({ type: 'setColumnOrder', columns: [...columns].reverse() });
  rejected({ type: 'setColumnOrder', columns: columns.slice(1) }, /columns/);
  rejected({ type: 'setColumnOrder', columns: [...columns.slice(1), 'repository'] }, /columns/);
  rejected({ type: 'setColumnOrder', columns: 'branch' }, /columns/);
});

test('Cmd/Ctrl+click on a commit names a known checkout and a full object ID; anything else is refused', () => {
  const oid = 'a'.repeat(40);
  const ok = validateAction({ type: 'compareClick', repoId: 'core', checkoutId: 'core-main', oid }, context);
  assert.deepEqual(ok, { kind: 'action', action: { type: 'compareClick', repoId: 'core', checkoutId: 'core-main', oid } });
  assert.notEqual(validateAction({ type: 'compareClick', repoId: 'core', checkoutId: 'missing', oid }, context).kind, 'action');
  assert.notEqual(validateAction({ type: 'compareClick', repoId: '/etc', checkoutId: 'core-main', oid }, context).kind, 'action');
  for (const bad of ['HEAD', 'a'.repeat(39), 'A'.repeat(40), `${oid}\n`, '../../etc/passwd', 7]) {
    assert.notEqual(validateAction({ type: 'compareClick', repoId: 'core', checkoutId: 'core-main', oid: bad }, context).kind, 'action');
  }
  // An unlisted extra field is refused like in every other message.
  assert.notEqual(validateAction({ type: 'compareClick', repoId: 'core', checkoutId: 'core-main', oid, base: oid }, context).kind, 'action');
});

test('the Compare button names a known checkout; anything else is refused', () => {
  const message = { type: 'requestCompare', repoId: 'core', checkoutId: 'core-main', pick: false };
  for (const pick of [false, true]) {
    assert.deepEqual(validateAction({ ...message, pick }, context), { kind: 'action', action: { ...message, pick } });
  }
  assert.notEqual(validateAction({ ...message, checkoutId: 'missing' }, context).kind, 'action');
  assert.notEqual(validateAction({ ...message, repoId: '/etc' }, context).kind, 'action');
  assert.notEqual(validateAction({ ...message, pick: 'yes' }, context).kind, 'action');
});
