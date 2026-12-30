// Build the Node-API addon for one target and stage it as native-bin/<target>/superwatch.node.
// Developer/packaging step only: never runs at activation and installs nothing.
import { spawn } from 'node:child_process';
import { copyFile, mkdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { targets } from './native-targets.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const target = process.argv[2] && !process.argv[2].startsWith('--') ? process.argv[2] : `${process.platform}-${process.arch}`;
const spec = targets[target];
if (!spec) throw new Error(`Unsupported native target: ${target}`);
// A different target directory could hold stale artifacts from another build.
if (process.env.CARGO_TARGET_DIR) throw new Error('CARGO_TARGET_DIR is not supported by build-native; unset it');
await new Promise((resolve, reject) => {
  const child = spawn('cargo', ['build', '--manifest-path', path.join(root, 'native/Cargo.toml'),
    '-p', 'superwatch-addon', '--release', '--locked', '--target', spec.rust],
  // Panic messages carry source paths: keep the builder's home directory out of the binary.
  { stdio: 'inherit', shell: false, env: { ...process.env,
    RUSTFLAGS: [process.env.RUSTFLAGS, `--remap-path-prefix=${os.homedir()}=/build`].filter(Boolean).join(' ') } });
  child.once('error', reject);
  child.once('exit', (code) => (code === 0 ? resolve() : reject(new Error(`cargo exit ${code}`))));
});
const output = path.join(root, 'native-bin', target);
await mkdir(output, { recursive: true });
await copyFile(path.join(root, 'native', 'target', spec.rust, 'release', spec.library), path.join(output, 'superwatch.node'));
console.log(`build-native: staged native-bin/${target}/superwatch.node`);
