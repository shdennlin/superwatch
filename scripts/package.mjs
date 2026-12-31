// Build a private, target-matched VSIX from a clean staging directory. Never publishes.
// Usage: node scripts/package.mjs [--target <target>]   (default: this host)
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { binaryFormat, formats, targets } from './native-targets.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const flag = process.argv.indexOf('--target');
const target = flag >= 0 ? process.argv[flag + 1] : `${process.platform}-${process.arch}`;
if (!targets[target]) throw new Error(`Unsupported package target: ${target}`);

const run = (args, cwd = root) => {
  const result = spawnSync(process.execPath, args, { cwd, stdio: 'inherit', shell: false });
  if (result.status !== 0) throw new Error(`${args.join(' ')} failed (${result.status})`);
};

const binary = path.join(root, 'native-bin', target, 'superwatch.node');
if (!existsSync(binary)) throw new Error(`Build the ${target} addon first: node scripts/build-native.mjs ${target}`);
const format = binaryFormat(readFileSync(binary));
if (format.kind !== formats[target].kind || format.cpu !== formats[target].cpu) {
  throw new Error(`native-bin/${target}/superwatch.node is ${format.kind}/${format.cpu}, expected ${formats[target].kind}/${formats[target].cpu}`);
}

const staging = mkdtempSync(path.join(os.tmpdir(), 'superwatch-stage-'));
try {
  // Host modules compiled fresh into staging, without source maps.
  run([path.join(root, 'node_modules/typescript/bin/tsc'), '-p', path.join(root, 'tsconfig.json'),
    '--outDir', path.join(staging, 'out'), '--sourceMap', 'false']);
  run([path.join(root, 'scripts/build-webview.mjs')]);
  mkdirSync(path.join(staging, 'media'));
  for (const file of ['main.js', 'styles.css']) copyFileSync(path.join(root, 'media', file), path.join(staging, 'media', file));
  // The extension, Activity Bar and panel tab icons (sources in assets/, tracked).
  mkdirSync(path.join(staging, 'assets'));
  for (const file of ['icon.png', 'activity.svg', 'tab-dark.svg', 'tab-light.svg']) copyFileSync(path.join(root, 'assets', file), path.join(staging, 'assets', file));
  mkdirSync(path.join(staging, 'native-bin', target), { recursive: true });
  copyFileSync(binary, path.join(staging, 'native-bin', target, 'superwatch.node'));
  copyFileSync(path.join(root, 'README.md'), path.join(staging, 'README.md'));
  // The licenses travel with the binary they cover; a stale list stops the build.
  run([path.join(root, 'scripts/third-party-notices.mjs'), '--check']);
  for (const file of ['LICENSE', 'THIRD_PARTY_NOTICES.md']) copyFileSync(path.join(root, file), path.join(staging, file));
  const manifest = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
  if (manifest.private !== true) throw new Error('package.json must stay private');
  delete manifest.scripts;
  delete manifest.devDependencies;
  writeFileSync(path.join(staging, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`);

  const artifacts = path.join(root, 'artifacts');
  mkdirSync(artifacts, { recursive: true });
  const out = path.join(artifacts, `${manifest.name}-${manifest.version}-${target}.vsix`);
  rmSync(out, { force: true });
  const vscePackage = createRequire(import.meta.url).resolve('@vscode/vsce/package.json');
  const vsceBin = path.join(path.dirname(vscePackage), JSON.parse(readFileSync(vscePackage, 'utf8')).bin.vsce);
  // Package only: no version argument, no publish, secret scanning left on. vsce rewrites
  // the README's relative links to the `repository` in package.json.
  run([vsceBin, 'package', '--target', target, '--out', out, '--no-dependencies', '--skip-license'], staging);
  run([path.join(root, 'scripts/check-package.mjs'), out, target]);
} finally {
  rmSync(staging, { recursive: true, force: true });
}
