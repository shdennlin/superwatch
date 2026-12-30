// Source of truth for native targets: build, loader and package tests use this.
export const targets = Object.freeze({
  'darwin-arm64': { rust: 'aarch64-apple-darwin', library: 'libsuperwatch_addon.dylib' },
  'darwin-x64': { rust: 'x86_64-apple-darwin', library: 'libsuperwatch_addon.dylib' },
  'win32-x64': { rust: 'x86_64-pc-windows-msvc', library: 'superwatch_addon.dll' },
  'linux-x64': { rust: 'x86_64-unknown-linux-gnu', library: 'libsuperwatch_addon.so' },
});

/** Expected binary format per target, checked by magic bytes. */
export const formats = Object.freeze({
  'darwin-arm64': { kind: 'mach-o', cpu: 'arm64' },
  'darwin-x64': { kind: 'mach-o', cpu: 'x86_64' },
  'win32-x64': { kind: 'pe', cpu: 'x86_64' },
  'linux-x64': { kind: 'elf', cpu: 'x86_64' },
});

/** Identify a native library's format and CPU from its first bytes. */
export function binaryFormat(bytes) {
  const view = Buffer.from(bytes.buffer ?? bytes, bytes.byteOffset ?? 0, bytes.byteLength ?? bytes.length);
  if (view.length >= 8 && view.readUInt32LE(0) === 0xfeedfacf) {
    const cpu = view.readUInt32LE(4);
    return { kind: 'mach-o', cpu: cpu === 0x0100000c ? 'arm64' : cpu === 0x01000007 ? 'x86_64' : `0x${cpu.toString(16)}` };
  }
  if (view.length >= 20 && view[0] === 0x7f && view.toString('latin1', 1, 4) === 'ELF') {
    const machine = view.readUInt16LE(18);
    return { kind: 'elf', cpu: machine === 0x3e ? 'x86_64' : machine === 0xb7 ? 'arm64' : `0x${machine.toString(16)}` };
  }
  if (view.length >= 64 && view.toString('latin1', 0, 2) === 'MZ') {
    const pe = view.readUInt32LE(0x3c);
    if (view.length >= pe + 6 && view.toString('latin1', pe, pe + 4) === 'PE\0\0') {
      const machine = view.readUInt16LE(pe + 4);
      return { kind: 'pe', cpu: machine === 0x8664 ? 'x86_64' : machine === 0xaa64 ? 'arm64' : `0x${machine.toString(16)}` };
    }
  }
  return { kind: 'unknown', cpu: 'unknown' };
}
