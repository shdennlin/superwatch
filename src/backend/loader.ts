/** Target-aware native addon loading. The extension host's own platform decides; the
 * UI kind or a browser-reported platform never does. Only the packaged
 * `native-bin/<target>/superwatch.node` is ever loaded. */
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import type { NativeAddon } from './contracts';

export function nativeTarget(platform: string, arch: string, musl = false): string {
  const value = `${platform}-${arch}`;
  if (value === 'linux-x64' && musl) throw new Error('Unsupported Linux libc: musl');
  if (['darwin-arm64', 'darwin-x64', 'win32-x64', 'linux-x64'].includes(value)) return value;
  throw new Error(`Unsupported native target: ${value}`);
}

/** glibc reports a runtime version in the process report; musl does not. */
export function hostIsMusl(): boolean {
  if (process.platform !== 'linux') return false;
  const report = process.report?.getReport() as { header?: { glibcVersionRuntime?: string } } | undefined;
  return !report?.header?.glibcVersionRuntime;
}

export type LoadFailureKind = 'unsupportedTarget' | 'missingBinary' | 'loadFailed' | 'protocol';
export type LoadResult =
  | { ok: true; addon: NativeAddon; target: string; file: string }
  | { ok: false; kind: LoadFailureKind; message: string };

export interface LoadDeps {
  platform: string;
  arch: string;
  musl: boolean;
  exists(file: string): boolean;
  load(file: string): unknown;
}

const hostRequire = createRequire(__filename);

export function hostDeps(): LoadDeps {
  return {
    platform: process.platform,
    arch: process.arch,
    musl: hostIsMusl(),
    exists: existsSync,
    load: (file) => hostRequire(file),
  };
}

const EXPORTS = ['contractVersion', 'createEngine', 'request', 'cancel', 'disposeEngine'] as const;

function isAddon(value: unknown): value is NativeAddon {
  return typeof value === 'object' && value !== null
    && EXPORTS.every((name) => typeof (value as Record<string, unknown>)[name] === 'function');
}

export function loadNative(extensionRoot: string, deps: LoadDeps = hostDeps()): LoadResult {
  let target: string;
  try {
    target = nativeTarget(deps.platform, deps.arch, deps.musl);
  } catch (error) {
    return { ok: false, kind: 'unsupportedTarget', message: `${(error as Error).message}. Superwatch ships native binaries for darwin-arm64, darwin-x64, win32-x64 and linux-x64 (glibc).` };
  }
  const file = join(extensionRoot, 'native-bin', target, 'superwatch.node');
  if (!deps.exists(file)) {
    return { ok: false, kind: 'missingBinary', message: `The native binary for ${target} is missing from this package (${file}). Install the package built for ${target}.` };
  }
  let loaded: unknown;
  try {
    loaded = deps.load(file);
  } catch (error) {
    return { ok: false, kind: 'loadFailed', message: `The native binary for ${target} could not be loaded: ${(error as Error).message}` };
  }
  if (!isAddon(loaded)) {
    return { ok: false, kind: 'protocol', message: `The native binary for ${target} does not expose the Superwatch API.` };
  }
  let version: unknown;
  try {
    version = loaded.contractVersion();
  } catch (error) {
    return { ok: false, kind: 'protocol', message: `contractVersion() failed: ${(error as Error).message}` };
  }
  if (version !== 1) {
    return { ok: false, kind: 'protocol', message: `The native binary speaks contract ${String(version)}; this extension needs contract 1.` };
  }
  return { ok: true, addon: loaded, target, file };
}
