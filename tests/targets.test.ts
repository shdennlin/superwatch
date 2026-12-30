import assert from 'node:assert/strict';
import { test } from 'node:test';
import { nativeTarget, loadNative, type LoadDeps } from '../src/backend/loader';

test('supported host targets map to their native directory', () => {
  for (const [platform, arch] of [['darwin', 'arm64'], ['darwin', 'x64'], ['win32', 'x64'], ['linux', 'x64']]) {
    assert.equal(nativeTarget(platform, arch), `${platform}-${arch}`);
  }
});

test('unsupported architectures and musl are rejected explicitly', () => {
  assert.throws(() => nativeTarget('linux', 'arm64'), /Unsupported native target: linux-arm64/);
  assert.throws(() => nativeTarget('win32', 'arm64'), /Unsupported native target/);
  assert.throws(() => nativeTarget('linux', 'x64', true), /musl/);
});

function deps(overrides: Partial<LoadDeps> = {}): LoadDeps {
  return {
    platform: 'linux', arch: 'x64', musl: false,
    exists: () => true,
    load: () => ({
      contractVersion: () => 1, createEngine: () => 'e', request: async () => '{}',
      cancel: () => undefined, disposeEngine: async () => undefined,
    }),
    ...overrides,
  };
}

test('the extension host platform decides, not the UI', () => {
  // A macOS UI connected to a Linux workspace: the host process reports linux.
  let loaded = '';
  const result = loadNative('/ext', deps({ load: (file) => { loaded = file; return deps().load(file); } }));
  assert.equal(result.ok, true);
  assert.equal(loaded, '/ext/native-bin/linux-x64/superwatch.node');
});

test('load failures map to distinct actionable diagnostics', () => {
  const unsupported = loadNative('/ext', deps({ arch: 'arm64' }));
  assert.deepEqual(unsupported.ok ? null : unsupported.kind, 'unsupportedTarget');
  const missing = loadNative('/ext', deps({ exists: () => false }));
  assert.deepEqual(missing.ok ? null : missing.kind, 'missingBinary');
  const abi = loadNative('/ext', deps({ load: () => { throw new Error('dlopen failed: wrong ABI'); } }));
  assert.equal(abi.ok ? null : abi.kind, 'loadFailed');
  assert.match(abi.ok ? '' : abi.message, /wrong ABI/);
  const protocol = loadNative('/ext', deps({ load: () => ({ ...deps().load(''), contractVersion: () => 2 }) }));
  assert.equal(protocol.ok ? null : protocol.kind, 'protocol');
  const shape = loadNative('/ext', deps({ load: () => ({ contractVersion: () => 1 }) }));
  assert.equal(shape.ok ? null : shape.kind, 'protocol');
});
