// Create a disposable fixture with the make_fixture example, run the extension suites
// against it, then remove only the directory created here.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { diff, manifest } from './fs-manifest.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dir = mkdtempSync(path.join(tmpdir(), 'superwatch-fixture-'));
try {
  const made = spawnSync('cargo', ['run', '-q', '--manifest-path', path.join(root, 'native/Cargo.toml'),
    '-p', 'superwatch-core', '--example', 'make_fixture', '--', dir], { encoding: 'utf8', shell: false });
  if (made.status !== 0) throw new Error(`make_fixture failed: ${made.stderr}`);
  const workspace = made.stdout.trim();
  // Read-only evidence: the whole fixture (superproject, nested repos, outside worktree).
  const before = manifest(dir);
  const result = spawnSync(process.execPath, [path.join(root, 'scripts/run-extension-tests.mjs')],
    { stdio: 'inherit', env: { ...process.env, SUPERWATCH_TEST_WORKSPACE: workspace }, shell: false });
  const changed = diff(before, manifest(dir));
  console.log(`# fixture manifest: ${Object.keys(before).length} files, ${changed.length} changed`);
  if (changed.length) console.error(`test-extension: the monitored fixture changed:\n  ${changed.join('\n  ')}`);
  process.exitCode = result.status === 0 && changed.length === 0 ? 0 : 1;
} finally {
  rmSync(dir, { recursive: true, force: true });
}
