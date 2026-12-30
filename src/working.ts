/** How one uncommitted path is opened: a diff of HEAD against the file on disk, the
 * Explorer for an untracked folder, Superwatch's own page for a submodule, or a reason
 * it cannot be. Pure (no `vscode`), so every case is unit-tested; the host turns a plan
 * into URIs. */
import type { WorkingFile } from './backend/contracts';

export type Side = { kind: 'head'; oid: string } | { kind: 'empty' } | { kind: 'disk'; parts: string[] };
export type WorkingPlan =
  | { kind: 'diff'; left: Side; right: Side; title: string }
  | { kind: 'reveal'; parts: string[] }
  | { kind: 'repository'; path: string }
  | { kind: 'unsupported'; reason: string };

/** What the host knows about the listing: HEAD then, and the checkout's directory
 * relative to the root (`null` outside it). */
export type Listing = { head: string | null; workdir: string | null };

export const OUTSIDE_ROOT = 'This worktree is outside the Superwatch root, so its files cannot be opened here; use Source Control.';

export function workingPlan(listing: Listing, file: WorkingFile, platform: string): WorkingPlan {
  if (listing.workdir === null) return { kind: 'unsupported', reason: OUTSIDE_ROOT };
  const bare = file.path.endsWith('/') ? file.path.slice(0, -1) : file.path;
  const base = listing.workdir === '.' ? [] : listing.workdir.split('/');
  // A submodule is a commit, not a file: its own Superwatch page shows where it moved.
  if (file.entry === 'submodule') return { kind: 'repository', path: [...base, ...bare.split('/')].join('/') };
  // Names with a backslash or colon are legal here but not on Windows.
  if (platform === 'win32' && /[\\:]/.test(bare)) {
    return { kind: 'unsupported', reason: `“${bare}” cannot be opened on this system.` };
  }
  const parts = [...base, ...bare.split('/')];
  if (file.path.endsWith('/')) return { kind: 'reveal', parts };
  // HEAD's version on the left whenever HEAD has the path: a file only removed from the
  // index (`git rm --cached`) still compares with what HEAD has. A path HEAD lacks (new
  // in the index, or untracked and not staged) reads as empty; asking the Git extension
  // for HEAD's version of it fails with "nonexistent file".
  const inHead = file.change !== 'added' && !(file.change === 'untracked' && !file.staged);
  const left: Side = listing.head && inHead ? { kind: 'head', oid: listing.head } : { kind: 'empty' };
  const right: Side = file.change === 'deleted' ? { kind: 'empty' } : { kind: 'disk', parts };
  return { kind: 'diff', left, right, title: `${bare.slice(bare.lastIndexOf('/') + 1)} (HEAD ↔ Working Tree)` };
}

/** `parts` joined under `dir`, or `null` when the result would leave `dir`. Tree paths
 * allow `\\` and `:` (legal names here), and on Windows those are separators, so every
 * disk path is checked after it is built, whatever validated it before. */
export function insideDir(dir: string, parts: readonly string[],
  pathApi: Pick<typeof import('node:path'), 'resolve' | 'relative' | 'isAbsolute' | 'sep'>): string | null {
  const full = pathApi.resolve(dir, ...parts);
  const rel = pathApi.relative(pathApi.resolve(dir), full);
  // Leaving means `..` itself or `..` followed by a separator; `..env` is a name.
  const leaves = rel === '..' || rel.startsWith(`..${pathApi.sep}`);
  return rel === '' || leaves || pathApi.isAbsolute(rel) ? null : full;
}
