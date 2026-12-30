import { expect, test } from 'bun:test';
import * as nodePath from 'node:path';
import { insideDir, workingPlan } from '../src/working';
import type { WorkingFile } from '../src/backend/contracts';

const HEAD = 'a'.repeat(40);
const file = (path: string, change: WorkingFile['change'], extra: Partial<WorkingFile> = {}): WorkingFile =>
  ({ path, change, entry: 'file', staged: false, unstaged: true, ...extra });
const at = (workdir: string | null, head: string | null = HEAD) => ({ head, workdir });

test('a modified file: HEAD on the left, the file on disk on the right', () => {
  expect(workingPlan(at('.'), file('src/a.ts', 'modified'), 'darwin')).toEqual({
    kind: 'diff', left: { kind: 'head', oid: HEAD }, right: { kind: 'disk', parts: ['src', 'a.ts'] }, title: 'a.ts (HEAD ↔ Working Tree)',
  });
  // Inside a nested checkout the disk path starts at its directory.
  expect(workingPlan(at('services/m04'), file('a.ts', 'modified'), 'darwin'))
    .toMatchObject({ right: { kind: 'disk', parts: ['services', 'm04', 'a.ts'] } });
});

test('D: removed from the index but still on disk compares against HEAD, not an empty side', () => {
  // `git rm --cached f`: staged deletion plus an untracked file of the same name.
  const plan = workingPlan(at('.'), file('f.txt', 'untracked', { staged: true, unstaged: true }), 'darwin');
  expect(plan).toMatchObject({ kind: 'diff', left: { kind: 'head', oid: HEAD }, right: { kind: 'disk' } });
});

test('deleted on disk: HEAD against an empty side; a repository with no commits has an empty left', () => {
  expect(workingPlan(at('.'), file('gone.txt', 'deleted'), 'darwin'))
    .toMatchObject({ left: { kind: 'head', oid: HEAD }, right: { kind: 'empty' } });
  expect(workingPlan(at('.', null), file('new.txt', 'untracked'), 'darwin'))
    .toMatchObject({ left: { kind: 'empty' }, right: { kind: 'disk' } });
});

test('an untracked or newly added file has an empty left side even when HEAD exists', () => {
  // Asking the Git extension for HEAD's copy of a path HEAD lacks fails the whole diff.
  expect(workingPlan(at('.'), file('new.txt', 'untracked', { staged: false }), 'darwin'))
    .toMatchObject({ left: { kind: 'empty' }, right: { kind: 'disk' } });
  expect(workingPlan(at('.'), file('added.txt', 'added', { staged: true }), 'darwin'))
    .toMatchObject({ left: { kind: 'empty' }, right: { kind: 'disk' } });
});

test('B: a submodule is never a disk diff; it opens that repository by its root-relative path', () => {
  expect(workingPlan(at('.'), file('libs/child', 'modified', { entry: 'submodule' }), 'darwin'))
    .toEqual({ kind: 'repository', path: 'libs/child' });
  expect(workingPlan(at('services/m04'), file('vendor/x', 'modified', { entry: 'submodule' }), 'darwin'))
    .toEqual({ kind: 'repository', path: 'services/m04/vendor/x' });
});

test('an untracked folder is revealed, not diffed', () => {
  expect(workingPlan(at('.'), file('notes/', 'untracked'), 'darwin')).toEqual({ kind: 'reveal', parts: ['notes'] });
});

test('L: a worktree outside the root, or a name the platform cannot hold, says why instead of doing nothing', () => {
  expect(workingPlan(at(null), file('a.ts', 'modified'), 'darwin'))
    .toMatchObject({ kind: 'unsupported', reason: expect.stringMatching(/outside the Superwatch root/) });
  expect(workingPlan(at('.'), file('a:b.txt', 'untracked'), 'win32'))
    .toMatchObject({ kind: 'unsupported', reason: expect.stringMatching(/cannot be opened on this system/) });
  // Legal on macOS and Linux.
  expect(workingPlan(at('.'), file('a:b\\c.txt', 'untracked'), 'darwin'))
    .toMatchObject({ kind: 'diff', right: { kind: 'disk', parts: ['a:b\\c.txt'] } });
});

test('disk paths are checked after they are built: nothing outside the directory, with either separator', () => {
  expect(insideDir('/work/root', ['src', 'a.ts'], nodePath.posix)).toBe('/work/root/src/a.ts');
  expect(insideDir('/work/root', ['a:b\\c.txt'], nodePath.posix)).toBe('/work/root/a:b\\c.txt');
  expect(insideDir('/work/root', ['..', 'etc'], nodePath.posix)).toBeNull();
  expect(insideDir('/work/root', [], nodePath.posix)).toBeNull();
  // On Windows a backslash or drive in a name would escape: refused.
  expect(insideDir('C:\\work\\root', ['..\\..\\x'], nodePath.win32)).toBeNull();
  expect(insideDir('C:\\work\\root', ['D:\\x'], nodePath.win32)).toBeNull();
  expect(insideDir('C:\\work\\root', ['src', 'a.ts'], nodePath.win32)).toBe('C:\\work\\root\\src\\a.ts');
});

test('#4: names that only start with two dots are inside; `..` itself and `../x` are not', () => {
  expect(insideDir('/r', ['..env'], nodePath.posix)).toBe('/r/..env');
  expect(insideDir('/r', ['...', 'x'], nodePath.posix)).toBe('/r/.../x');
  expect(insideDir('/r', ['..foo', 'x'], nodePath.posix)).toBe('/r/..foo/x');
  expect(insideDir('/r', ['..'], nodePath.posix)).toBeNull();
  expect(insideDir('/r', ['..', 'x'], nodePath.posix)).toBeNull();
  expect(insideDir('C:\\r', ['..env'], nodePath.win32)).toBe('C:\\r\\..env');
  expect(insideDir('C:\\r', ['..', 'x'], nodePath.win32)).toBeNull();
});
