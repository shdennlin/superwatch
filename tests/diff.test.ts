import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { FileContent } from '../src/backend/contracts';
import { decodeSide, diffTitle, documentText, encodeSide } from '../src/diff';

const OID = 'a'.repeat(40);

test('a side round-trips through its URI path and query', () => {
  for (const side of [
    { repoId: 'services/api', checkoutId: 'services/api#main', oid: OID, path: 'src/<b>main</b>.rs' },
    { repoId: '.', checkoutId: '.#main', oid: null, path: '名前/空 白.txt' },
  ]) {
    const { path, query } = encodeSide(side);
    assert.deepEqual(decodeSide(path, query), side);
  }
});

test('malformed or escaping URIs are refused', () => {
  const good = encodeSide({ repoId: 'r', checkoutId: 'r#main', oid: OID, path: 'a.txt' });
  for (const [path, query] of [
    ['/../etc/passwd', good.query], ['/a/./b', good.query], ['/a//b', good.query], ['a.txt', good.query], ['/', good.query],
    // (A backslash is a legal name in a tree: see the round-trip case below.)
    ['/a\u0000b', good.query],
    [good.path, '{'], [good.path, '[]'], [good.path, JSON.stringify({ repo: 'r', checkout: 'r#main', oid: 'HEAD' })],
    [good.path, JSON.stringify({ repo: '', checkout: 'r#main', oid: OID })],
    [good.path, JSON.stringify({ repo: 'r', checkout: 'r#main', oid: OID.toUpperCase() })],
  ]) assert.equal(decodeSide(path, query), null, `${path} ${query}`);
});

const content = (overrides: Partial<FileContent>): FileContent => ({
  version: 1, generation: 1, repoId: 'r', checkoutId: 'r#main', oid: OID, path: 'a', entry: 'file', binary: false,
  size: 3, text: 'abc', truncated: false, ...overrides,
});

test('document text: files as stored, a note for binary, oversized and cut files, nothing for a missing side', () => {
  assert.equal(documentText(content({})), 'abc');
  assert.equal(documentText(null), '');
  assert.equal(documentText(content({ entry: 'missing', text: null, size: 0 })), '');
  assert.match(documentText(content({ binary: true, text: null, size: 9 })), /^Binary file not shown \(9 bytes\)/);
  assert.match(documentText(content({ text: null, truncated: true, size: 99_999_999 })), /too large/);
  assert.match(documentText(content({ truncated: true, size: 5_000_000 })), /^abc\n\n\[Superwatch shows the first 4 MiB of 5000000 bytes/);
  assert.equal(documentText(content({ entry: 'submodule', text: `Subproject commit ${OID}\n` })), `Subproject commit ${OID}\n`);
});

test('the diff title names the file and both sides', () => {
  assert.equal(diffTitle('src/a.rs', 'b'.repeat(40), OID), 'a.rs (bbbbbbb ↔ aaaaaaa)');
  assert.equal(diffTitle('new.txt', null, OID), 'new.txt ((none) ↔ aaaaaaa)');
});

test('second review #3: a side for a legal tree name (colon, backslash) round-trips; escapes do not', () => {
  for (const path of ['a:b.txt', 'notes\\old.md', '..env']) {
    const side = { repoId: 'r', checkoutId: 'r#main', oid: null, path };
    const { path: uriPath, query } = encodeSide(side);
    assert.deepEqual(decodeSide(uriPath, query), side, path);
  }
  for (const bad of ['/../x', '/a//b', '/./a', '/']) assert.equal(decodeSide(bad, JSON.stringify({ repo: 'r', checkout: 'c', oid: null })), null, bad);
});
