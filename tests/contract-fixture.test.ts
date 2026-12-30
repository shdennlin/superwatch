import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import ts from 'typescript';
import type { Field, NativeRequest, NativeResponse, Snapshot } from '../src/backend/contracts';

const fixturePath = fileURLToPath(new URL('./fixtures/contracts/snapshot-v1.json', import.meta.url));

test('shared snapshot fixture has the version-one header and representative states', () => {
  // Runtime decoding is deliberately owned by H2. This checks the shared golden header.
  const snapshot: Snapshot = JSON.parse(readFileSync(fixturePath, 'utf8'));
  assert.equal(snapshot.version, 1);
  assert.equal(snapshot.localOnly, true);
  assert.equal(snapshot.repositories.length, 2);
  assert.equal(snapshot.repositories[0].pointer, null);
  assert.equal(snapshot.repositories[0].checkouts[0].base.state, 'exact');
  assert.equal(snapshot.repositories[1].checkouts[0].upstream.state, 'unavailable');
  assert.equal(snapshot.repositories[1].pointer?.state, 'exact');
});

// Compile the consumer too: the extension's tsconfig only includes src/.
test('the platform-independent contract types compile and discriminate their variants', () => {
  const program = ts.createProgram([fileURLToPath(import.meta.url)], {
    noEmit: true, strict: true, skipLibCheck: true, target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler,
    esModuleInterop: true, types: ['node'],
  });
  const diagnostics = ts.getPreEmitDiagnostics(program);
  assert.equal(diagnostics.length, 0, ts.formatDiagnosticsWithColorAndContext(diagnostics, {
    getCurrentDirectory: () => process.cwd(), getCanonicalFileName: (file) => file,
    getNewLine: () => '\n',
  }));
});

const exact: Field<boolean> = { state: 'exact', value: false };
const request: NativeRequest = { version: 1, generation: 0, op: 'releaseRoot', rootId: 'root' };
const failure: NativeResponse = {
  version: 1, requestId: 'req', generation: 0, ok: false,
  error: { code: 'changedDuringRefresh', message: 'Repository changed' },
};
// @ts-expect-error version two is not the version-one contract
const future: NativeRequest = { version: 2, generation: 0, op: 'releaseRoot', rootId: 'root' };
// @ts-expect-error exact values do not have an issue code
const invalidField: Field<boolean> = { state: 'exact', reason: 'shallow', value: true };
void [exact, request, failure, future, invalidField];
