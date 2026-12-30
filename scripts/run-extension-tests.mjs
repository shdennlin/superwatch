// Run the extension-host suites against an explicitly supplied disposable fixture.
// SUPERWATCH_TEST_WORKSPACE (absolute) is required; there is no fallback to an open
// project. VS Code: the locally installed app by default (SUPERWATCH_VSCODE overrides
// the path); setting SUPERWATCH_TEST_VSCODE_VERSION makes @vscode/test-electron
// download and use that version instead.
import { runTests } from '@vscode/test-electron';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const workspace = process.env.SUPERWATCH_TEST_WORKSPACE;
if (!workspace || !path.isAbsolute(workspace)) {
  throw new Error('Set SUPERWATCH_TEST_WORKSPACE to an absolute disposable fixture directory');
}
if (!statSync(workspace).isDirectory()) throw new Error('Test workspace is not a directory');
const version = process.env.SUPERWATCH_TEST_VSCODE_VERSION;
const executable = process.env.SUPERWATCH_VSCODE ?? '/Applications/Visual Studio Code.app/Contents/MacOS/Code';
if (!version && !existsSync(executable)) {
  throw new Error(`VS Code not found at ${executable}; set SUPERWATCH_VSCODE or SUPERWATCH_TEST_VSCODE_VERSION`);
}

const run = (cmd, args) => {
  const result = spawnSync(cmd, args, { cwd: root, stdio: 'inherit', shell: false });
  if (result.status !== 0) process.exit(result.status ?? 1);
};
// Extension binaries/assets: host modules and the webview bundle.
run(process.execPath, [path.join(root, 'node_modules/typescript/bin/tsc'), '-p', 'tsconfig.json']);
run(process.execPath, [path.join(root, 'scripts/build-webview.mjs')]);
const output = path.join(root, '.test-out', 'extension', 'index.cjs');
mkdirSync(path.dirname(output), { recursive: true });
await build({ entryPoints: [path.join(root, 'tests/extension/index.ts')], outfile: output, platform: 'node',
  format: 'cjs', bundle: true, external: ['vscode'], target: 'node20', logLevel: 'warning' });
if (!existsSync(output)) throw new Error(`test entry was not built: ${output}`);

/** `runTests` always adds --disable-workspace-trust, so Restricted Mode is spawned directly. */
function spawnHost(args, env) {
  return new Promise((resolve) => {
    const child = spawn(executable, args, { env: { ...process.env, ...env }, stdio: 'inherit' });
    child.on('exit', (code) => resolve(code ?? 1));
  });
}

async function suite(name, { trust, userSettings = {} }) {
  const profile = mkdtempSync(path.join(tmpdir(), `superwatch-vscode-${name}-`));
  mkdirSync(path.join(profile, 'user', 'User'), { recursive: true });
  writeFileSync(path.join(profile, 'user', 'User', 'settings.json'), JSON.stringify(userSettings));
  const env = { SUPERWATCH_FIXTURE: workspace, SUPERWATCH_SUITE: name, SUPERWATCH_TEST_ASSUME_WINDOW_FOCUS: '1' };
  const common = [workspace, '--disable-extensions', '--skip-welcome', '--skip-release-notes', '--disable-updates',
    `--user-data-dir=${path.join(profile, 'user')}`, `--extensions-dir=${path.join(profile, 'extensions')}`];
  try {
    console.log(`# suite ${name}`);
    if (trust === 'disabled' || version) {
      if (trust !== 'disabled') throw new Error('Restricted Mode needs the local executable (runTests disables trust)');
      await runTests({ ...(version ? { version } : { vscodeExecutablePath: executable }), extensionDevelopmentPath: root,
        extensionTestsPath: output, extensionTestsEnv: env, launchArgs: common });
      return true;
    }
    const code = await spawnHost([...common, '--no-sandbox', '--disable-gpu-sandbox',
      `--extensionTestsPath=${output}`, `--extensionDevelopmentPath=${root}`], env);
    if (code !== 0) console.error(`run-extension-tests: suite ${name} exited with ${code}`);
    return code === 0;
  } catch (error) {
    console.error(`run-extension-tests: suite ${name}: ${error}`);
    return false;
  } finally {
    rmSync(profile, { recursive: true, force: true });
  }
}

let ok = await suite('commands', { trust: 'disabled' });
if (!version) {
  // The fixture lives outside the extension path and a fresh profile never trusts it.
  ok = (await suite('trust', { trust: 'enabled', userSettings: {
    'security.workspace.trust.startupPrompt': 'never', 'security.workspace.trust.banner': 'never' } })) && ok;
}
if (!ok) process.exitCode = 1;
