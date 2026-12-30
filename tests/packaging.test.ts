import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
// @ts-expect-error plain .mjs build scripts
import { binaryFormat, formats, targets } from '../scripts/native-targets.mjs';
// @ts-expect-error plain .mjs build scripts
import { checkPackage } from '../scripts/check-package.mjs';
import { nativeTarget } from '../src/backend/loader';

const root = join(import.meta.dir, '..');
const host = `${process.platform}-${process.arch}`;
const vsix = join(root, 'artifacts', `superwatch-${JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version}-darwin-arm64.vsix`);

test('one target mapping drives build, loader and packaging', () => {
  assert.deepEqual(Object.keys(targets).sort(), ['darwin-arm64', 'darwin-x64', 'linux-x64', 'win32-x64']);
  for (const name of Object.keys(targets)) {
    const [platform, arch] = name.split('-');
    assert.equal(nativeTarget(platform, arch), name, 'the loader accepts every packaged target');
    assert.match(targets[name].library, /superwatch_addon\.(dylib|dll|so)$/);
    assert.ok(formats[name]);
  }
  for (const [platform, arch, musl] of [['linux', 'arm64', false], ['win32', 'arm64', false], ['linux', 'x64', true], ['browser', 'wasm', false]] as const) {
    assert.throws(() => nativeTarget(platform, arch, musl));
  }
  const cargo = readFileSync(join(root, 'native/addon/Cargo.toml'), 'utf8');
  assert.match(cargo, /name = "superwatch_addon"/);
});

test('binary formats are recognised from magic bytes', () => {
  const real = readFileSync(join(root, 'native-bin', host, 'superwatch.node'));
  assert.deepEqual(binaryFormat(real), formats[host]);
  const elf = Buffer.alloc(64); elf.write('\x7fELF', 0, 'latin1'); elf.writeUInt16LE(0x3e, 18);
  assert.deepEqual(binaryFormat(elf), { kind: 'elf', cpu: 'x86_64' });
  const pe = Buffer.alloc(256); pe.write('MZ', 0, 'latin1'); pe.writeUInt32LE(0x80, 0x3c); pe.write('PE\0\0', 0x80, 'latin1'); pe.writeUInt16LE(0x8664, 0x84);
  assert.deepEqual(binaryFormat(pe), { kind: 'pe', cpu: 'x86_64' });
  assert.equal(binaryFormat(Buffer.from('not a binary')).kind, 'unknown');
});

test('the manifest stays private with no publish path', () => {
  const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  assert.equal(manifest.private, true);
  assert.ok(!Object.keys(manifest.scripts).some((k) => /publish/.test(k)));
  assert.ok(!JSON.stringify(manifest.scripts).includes('vsce publish'));
  assert.equal(manifest.license, 'MIT');
  assert.match(readFileSync(join(root, 'LICENSE'), 'utf8'), /^MIT License\n/);
});

test('the built private VSIX contains exactly the runtime files and one matching binary', { skip: !existsSync(vsix) }, () => {
  const result = checkPackage(vsix, 'darwin-arm64');
  assert.deepEqual(result.problems, []);
  const paths = result.files.map((f: { path: string }) => f.path);
  assert.ok(paths.includes('extension/native-bin/darwin-arm64/superwatch.node'));
  assert.ok(!paths.some((p: string) => p.endsWith('.map') || p.includes('/tests/') || p.includes('native/')));
  assert.ok(checkPackage(vsix, 'linux-x64').problems.length > 0, 'the same package is not valid for another target');
});

test('tampered packages are rejected', { skip: !existsSync(vsix) }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'superwatch-tamper-'));
  const variant = (name: string, files: Record<string, Buffer | string>) => {
    const copy = join(dir, `${name}.vsix`);
    copyFileSync(vsix, copy);
    const stage = join(dir, name);
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(join(stage, path, '..'), { recursive: true });
      writeFileSync(join(stage, path), content);
    }
    execFileSync('zip', ['-q', '-r', copy, ...Object.keys(files)], { cwd: stage });
    return checkPackage(copy, 'darwin-arm64').problems.join('\n');
  };
  assert.match(variant('relative-image', { 'extension/readme.md': '![x](docs/images/x.png)' }), /relative link in README/);
  assert.match(variant('test-file', { 'extension/tests/leak.js': 'x' }), /unexpected file|forbidden/);
  assert.match(variant('source-map', { 'extension/out/extension.js.map': '{}' }), /unexpected file|forbidden/);
  assert.match(variant('other-target', { 'extension/native-bin/linux-x64/superwatch.node': 'x' }), /exactly native-bin/);
  const elf = Buffer.alloc(64); elf.write('\x7fELF', 0, 'latin1'); elf.writeUInt16LE(0x3e, 18);
  assert.match(variant('wrong-binary', { 'extension/native-bin/darwin-arm64/superwatch.node': elf }), /binary is elf/);
});

test('controlled broken installs give precise load diagnostics without touching the real addon', async () => {
  const { loadNative, hostDeps } = await import('../src/backend/loader');
  const dir = mkdtempSync(join(tmpdir(), 'superwatch-broken-'));
  // No binary for this host.
  const missing = loadNative(dir, hostDeps());
  assert.equal(missing.ok ? '' : missing.kind, 'missingBinary');
  // A file that is not a loadable library.
  mkdirSync(join(dir, 'native-bin', host), { recursive: true });
  writeFileSync(join(dir, 'native-bin', host, 'superwatch.node'), 'not a library');
  const broken = loadNative(dir, hostDeps());
  assert.equal(broken.ok ? '' : broken.kind, 'loadFailed');
  // The real staged addon still loads and speaks contract 1.
  const real = loadNative(root, hostDeps());
  assert.ok(real.ok && real.addon.contractVersion() === 1);
});
