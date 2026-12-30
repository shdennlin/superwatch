import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

test('manifest declares the supported host extension contract', async () => {
  const packageJson = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));

  assert.equal(packageJson.private, true);
  assert.deepEqual(packageJson.extensionKind, ['workspace']);
  assert.equal(packageJson.engines.vscode, '^1.90.0');
  assert.equal(packageJson.devDependencies['@types/vscode'], '1.90.0');
  assert.equal(packageJson.scripts['build:webview'], 'node scripts/build-webview.mjs');
});
