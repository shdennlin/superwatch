import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { decodeResponse, DecodeError } from '../src/backend/decode';

const fixture = (name: string) =>
  readFileSync(new URL(`./fixtures/contracts/${name}`, import.meta.url), 'utf8');

// Registration reports only the root's hash; submodules may use the other format, so the
// client accepts both lengths like Rust does. Narrowing is still supported and tested.
const SHA1 = { hashLengths: [40, 64] };

function mutate(name: string, change: (value: any) => void): string {
  const value = JSON.parse(fixture(name));
  change(value);
  return JSON.stringify(value);
}

function rejects(json: string, pattern: RegExp, options = SHA1) {
  assert.throws(() => decodeResponse(json, options), (error: unknown) => {
    assert.ok(error instanceof DecodeError, String(error));
    assert.match(error.message, pattern);
    return true;
  });
}

test('every Rust golden response decodes to its operation', () => {
  const snapshot = decodeResponse(fixture('response-snapshot-v1.json'), SHA1);
  assert.equal(snapshot.ok && snapshot.op, 'snapshot');
  const history = decodeResponse(fixture('response-history-v1.json'), SHA1);
  assert.equal(history.ok && history.op === 'history' && history.data.commits.length, 2);
  const register = decodeResponse(fixture('response-register-v1.json'), SHA1);
  assert.equal(register.ok && register.op === 'registerRoot' && register.data.rootId, 'root-1');
  const release = decodeResponse(fixture('response-release-v1.json'), SHA1);
  assert.equal(release.ok && release.op === 'releaseRoot' && release.data, null);
  const error = decodeResponse(fixture('response-error-v1.json'), SHA1);
  assert.equal(!error.ok && error.error.code, 'changedDuringRefresh');
  const details = decodeResponse(fixture('response-commit-details-v1.json'), SHA1);
  assert.ok(details.ok && details.op === 'commitDetails');
  assert.equal(details.data.files.length, 3);
  assert.equal(details.data.files[0].additions, null);
  assert.equal(details.data.author.offset, 28800);
  assert.equal(history.ok && history.op === 'history' && history.data.commits[0].author, 'Ada Lovelace');
});

test('file content decodes; its text, entry and path are validated', () => {
  const name = 'response-file-content-v1.json';
  const decoded = decodeResponse(fixture(name), SHA1);
  assert.ok(decoded.ok && decoded.op === 'fileContent');
  assert.equal(decoded.data.text, 'fn main() {}\n// <script>x</script>\n');
  rejects(mutate(name, (v) => { v.data.entry = 'tree'; }), /entry/);
  rejects(mutate(name, (v) => { v.data.path = '../escape'; }), /path/);
  // Legal tree names (a colon, a backslash) decode; escapes still do not.
  for (const legal of ['a:b.txt', 'notes\\old.md']) {
    const ok = decodeResponse(JSON.stringify({ ...JSON.parse(fixture(name)), data: { ...JSON.parse(fixture(name)).data, path: legal } }), SHA1);
    assert.ok(ok.ok && ok.op === 'fileContent' && ok.data.path === legal, legal);
  }
  rejects(mutate(name, (v) => { v.data.text = 'x'.repeat(4_200_001); }), /text/);
  rejects(mutate(name, (v) => { delete v.data.text; }), /text/);
  rejects(mutate(name, (v) => { v.data.size = -1; }), /size/);
});

test('working changes decode; paths, kinds and the untracked-directory slash are validated', () => {
  const name = 'response-working-changes-v1.json';
  const decoded = decodeResponse(fixture(name), SHA1);
  assert.ok(decoded.ok && decoded.op === 'workingChanges');
  assert.deepEqual(decoded.data.files.map((f) => f.path), ['src/<b>main</b>.rs', 'gone.txt', 'notes/', 'x.txt', 'child', 'a:b\\c.txt']);
  // Legal names with a colon or backslashes are kept; a submodule says so.
  assert.equal(decoded.data.files[4].entry, 'submodule');
  assert.equal(decoded.data.files[0].entry, 'file');
  rejects(mutate(name, (v) => { v.data.files[0].entry = 'dir'; }), /files\[0\]\.entry/);
  rejects(mutate(name, (v) => { delete v.data.files[0].entry; }), /entry/);
  rejects(mutate(name, (v) => { v.data.files[1].path = 'a/../b'; }), /files\[1\]\.path/);
  rejects(mutate(name, (v) => { v.data.files[1].path = 'a\u0000b'; }), /files\[1\]\.path/);
  assert.equal(decoded.data.files[0].staged, true);
  rejects(mutate(name, (v) => { v.data.files[0].change = 'renamed'; }), /files\[0\]\.change/);
  rejects(mutate(name, (v) => { v.data.files[1].path = '../up'; }), /files\[1\]\.path/);
  rejects(mutate(name, (v) => { v.data.files[2].path = '/'; }), /files\[2\]\.path/);
  rejects(mutate(name, (v) => { v.data.files[2].path = 'a//'; }), /files\[2\]\.path/);
  rejects(mutate(name, (v) => { delete v.data.files[0].unstaged; }), /unstaged/);
  rejects(mutate(name, (v) => { v.data.head = 'HEAD'; }), /head/);
  assert.equal(decoded.data.workdir, '.worktrees/feature');
  rejects(mutate(name, (v) => { v.data.workdir = '/abs/path'; }), /workdir/);
  rejects(mutate(name, (v) => { v.data.workdir = '../outside'; }), /workdir/);
  rejects(mutate(name, (v) => { v.data.files = Array.from({ length: 5001 }, () => v.data.files[1]); }), /files/);
});

test('commit details and commit authors are validated field by field', () => {
  const name = 'response-commit-details-v1.json';
  rejects(mutate(name, (v) => { v.data.files[0].change = 'renamed'; }), /files\[0\]\.change/);
  rejects(mutate(name, (v) => { v.data.files[1].additions = -1; }), /files\[1\]\.additions/);
  rejects(mutate(name, (v) => { delete v.data.files[1].deletions; }), /deletions/);
  rejects(mutate(name, (v) => { v.data.files[0].extra = 1; }), /unknown field.*extra/);
  rejects(mutate(name, (v) => { v.data.files[0].path = ''; }), /files\[0\]\.path/);
  rejects(mutate(name, (v) => { v.data.comparedTo = 'HEAD'; }), /comparedTo/);
  rejects(mutate(name, (v) => { v.data.author.time = 1.5; }), /author\.time/);
  rejects(mutate(name, (v) => { delete v.data.committer; }), /committer/);
  rejects(mutate(name, (v) => { v.data.files = Array.from({ length: 1001 }, () => v.data.files[0]); }), /files/);
  rejects(mutate('response-history-v1.json', (v) => { delete v.data.commits[0].author; }), /commits\[0\]\.author/);
  rejects(mutate('response-history-v1.json', (v) => { v.data.commits[0].authorTime = '1'; }), /authorTime/);
});

test('envelope violations are rejected', () => {
  rejects('not json', /JSON/);
  rejects(mutate('response-error-v1.json', (v) => { v.version = 2; }), /version/);
  rejects(mutate('response-error-v1.json', (v) => { v.ok = 'false'; }), /ok/);
  rejects(mutate('response-error-v1.json', (v) => { v.extra = 1; }), /unknown field.*extra/);
  rejects(mutate('response-error-v1.json', (v) => { v.error.code = 'teapot'; }), /code/);
  rejects(mutate('response-snapshot-v1.json', (v) => { v.op = 'snapshots'; }), /op/);
  rejects(mutate('response-release-v1.json', (v) => { v.data = {}; }), /data/);
});

test('NaN-equivalent and unsafe numbers are rejected with their path', () => {
  rejects(mutate('response-error-v1.json', (v) => { v.generation = 1.5; }), /generation/);
  rejects(mutate('response-error-v1.json', (v) => { v.generation = -1; }), /generation/);
  rejects(mutate('response-error-v1.json', (v) => { v.generation = 2 ** 53; }), /generation/);
  rejects(mutate('response-history-v1.json', (v) => { v.data.commits[1].time = 'yesterday'; }),
    /data\.commits\[1\]\.time/);
  rejects(mutate('response-snapshot-v1.json', (v) => {
    v.data.repositories[0].checkouts[0].base.value.ahead = -3;
  }), /repositories\[0\]\.checkouts\[0\]\.base\.value\.ahead/);
});

test('a valid envelope cannot excuse malformed nested data', () => {
  rejects(mutate('response-history-v1.json', (v) => { v.data.commits[0].parents[1] = 'xyz'; }),
    /parents\[1\]/);
  rejects(mutate('response-snapshot-v1.json', (v) => {
    v.data.repositories[0].checkouts[0].status = { state: 'exact', value: { staged: true } };
  }), /status/);
  rejects(mutate('response-snapshot-v1.json', (v) => {
    v.data.repositories[0].checkouts[0].upstream.reason = 'later';
  }), /reason/);
  rejects(mutate('response-snapshot-v1.json', (v) => {
    v.data.repositories[0].checkouts[0].head = { state: 'exact', value: 'abc', reason: 'shallow' };
  }), /head/);
  rejects(mutate('response-history-v1.json', (v) => { v.data.boundary = 'maybe'; }), /boundary/);
});

test('snapshot structure is validated like the Rust contract', () => {
  rejects(mutate('response-snapshot-v1.json', (v) => { v.data.localOnly = false; }), /localOnly/);
  rejects(mutate('response-snapshot-v1.json', (v) => { v.data.repositories[1].parentId = 'ghost'; }),
    /parentId/);
  rejects(mutate('response-snapshot-v1.json', (v) => {
    v.data.repositories[0].pointer = v.data.repositories[1].pointer;
  }), /pointer/);
  rejects(mutate('response-snapshot-v1.json', (v) => {
    v.data.repositories[1].checkouts[0].repoId = 'root';
  }), /repoId/);
  rejects(mutate('response-snapshot-v1.json', (v) => { v.data.repositories[1].relativePath = '../x'; }),
    /relativePath/);
  rejects(mutate('response-snapshot-v1.json', (v) => {
    v.data.repositories[1].checkouts[0].id = v.data.repositories[0].checkouts[0].id;
  }), /duplicate checkout/);
});

test('object IDs follow the negotiated hash and oversized input is refused', () => {
  rejects(fixture('response-snapshot-v1.json'), /object ID/, { hashLengths: [64] });
  rejects(mutate('response-history-v1.json', (v) => { v.data.commits[0].subject = 'x'.repeat(70_000); }),
    /subject/);
  rejects(mutate('response-history-v1.json', (v) => {
    v.data.frontier = Array.from({ length: 30_000 }, () => v.data.frontier[0]);
  }), /frontier/);
  rejects(' '.repeat(64 * 1024 * 1024 + 1), /too large/);
});

test('an outline stays marked as one through decoding; a full snapshot is not', () => {
  const response = JSON.parse(fixture('response-snapshot-v1.json'));
  assert.equal((decodeResponse(JSON.stringify(response), SHA1) as any).data.partial, undefined);
  response.data.partial = true;
  assert.equal((decodeResponse(JSON.stringify(response), SHA1) as any).data.partial, true);
});
