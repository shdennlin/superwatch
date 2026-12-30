// Install a private VSIX into an isolated extensions directory with the local VS Code
// CLI and run a separate verifier extension against a disposable fixture.
// Usage: node scripts/smoke-package.mjs <vsix>
import { runTests } from '@vscode/test-electron';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { diff, manifest } from './fs-manifest.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const vsix = path.resolve(process.argv[2] ?? '');
if (!existsSync(vsix)) throw new Error(`VSIX not found: ${vsix}`);
const app = process.env.SUPERWATCH_VSCODE_APP ?? '/Applications/Visual Studio Code.app';
const executable = path.join(app, 'Contents/MacOS/Code');
const cli = path.join(app, 'Contents/Resources/app/bin/code');
const work = mkdtempSync(path.join(tmpdir(), 'superwatch-smoke-'));
try {
  const extensions = path.join(work, 'extensions');
  const user = path.join(work, 'user');
  mkdirSync(extensions);
  const install = spawnSync(cli, ['--extensions-dir', extensions, '--user-data-dir', user, '--install-extension', vsix, '--force'],
    { encoding: 'utf8', shell: false });
  if (install.status !== 0) throw new Error(`install failed: ${install.stderr || install.stdout}`);
  console.log(install.stdout.trim());

  const fixtureDir = path.join(work, 'fixture');
  mkdirSync(fixtureDir);
  const made = spawnSync('cargo', ['run', '-q', '--manifest-path', path.join(root, 'native/Cargo.toml'), '-p', 'superwatch-core',
    '--example', 'make_fixture', '--', fixtureDir], { encoding: 'utf8', shell: false });
  if (made.status !== 0) throw new Error(`make_fixture failed: ${made.stderr}`);
  const fixture = made.stdout.trim();

  const verifier = path.join(work, 'verifier');
  mkdirSync(verifier);
  writeFileSync(path.join(verifier, 'package.json'), JSON.stringify({
    name: 'superwatch-packaged-verifier', publisher: 'local', version: '0.0.0', private: true,
    engines: { vscode: '^1.90.0' }, main: './extension.js', activationEvents: [],
  }));
  writeFileSync(path.join(verifier, 'extension.js'), 'exports.activate = () => {};\n');
  const entry = path.join(verifier, 'test.cjs');
  await build({ entryPoints: [path.join(root, 'tests/extension/packaged.test.ts')], outfile: entry, platform: 'node',
    format: 'cjs', bundle: true, external: ['vscode'], target: 'node20', logLevel: 'warning' });

  const before = manifest(fixtureDir);
  await runTests({
    vscodeExecutablePath: executable,
    extensionDevelopmentPath: verifier,
    extensionTestsPath: entry,
    extensionTestsEnv: { SUPERWATCH_FIXTURE: fixture, SUPERWATCH_SOURCE: root },
    launchArgs: [fixture, `--extensions-dir=${extensions}`, `--user-data-dir=${user}`, '--skip-welcome', '--skip-release-notes'],
  });
  const changed = diff(before, manifest(fixtureDir));
  console.log(`packaged-smoke: fixture manifest ${Object.keys(before).length} files, ${changed.length} changed`);
  if (changed.length) throw new Error(`the packaged extension changed the fixture:\n  ${changed.join('\n  ')}`);
} finally {
  rmSync(work, { recursive: true, force: true });
}
