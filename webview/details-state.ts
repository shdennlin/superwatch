/** Browser-only state of the commit details panel: the file view (tree or list), folders
 * collapsed per commit, and code reviews (files viewed per commit under review). The
 * file view and reviews are kept in the webview state VS Code returns after a reload;
 * collapsed folders are not. */
export type FileView = 'tree' | 'list';

const MAX_REVIEWS = 50;
const MAX_REVIEW_FILES = 1000;

let view: FileView = 'tree';
const collapsed = new Map<string, Set<string>>();
/** Commit ID → reviewed paths, for commits under review (insertion order = age). */
const reviews = new Map<string, string[]>();
let changed: () => void = () => undefined;

/** Restore from the webview state; ignore anything malformed. */
export function restoreDetails(raw: unknown, onChange: () => void): void {
  changed = onChange;
  if (typeof raw !== 'object' || raw === null) return;
  const saved = raw as { fileView?: unknown; reviews?: unknown };
  if (saved.fileView === 'tree' || saved.fileView === 'list') view = saved.fileView;
  if (typeof saved.reviews === 'object' && saved.reviews !== null && !Array.isArray(saved.reviews)) {
    for (const [oid, paths] of Object.entries(saved.reviews as Record<string, unknown>).slice(-MAX_REVIEWS)) {
      if (/^[0-9a-f]{40,64}$/.test(oid) && Array.isArray(paths)) {
        reviews.set(oid, paths.filter((p): p is string => typeof p === 'string').slice(0, MAX_REVIEW_FILES));
      }
    }
  }
}

/** What to keep in the webview state. */
export function savedDetails(): { fileView: FileView; reviews: Record<string, string[]> } {
  return { fileView: view, reviews: Object.fromEntries(reviews) };
}

export const fileView = () => view;
export function setFileView(next: FileView): void {
  if (view === next) return;
  view = next;
  changed();
}

export const collapsedDirs = (oid: string): ReadonlySet<string> => collapsed.get(oid) ?? new Set();
export function toggleDir(oid: string, dir: string): void {
  const set = new Set(collapsed.get(oid) ?? []);
  if (set.has(dir)) set.delete(dir); else set.add(dir);
  collapsed.set(oid, set);
  changed();
}
export function setCollapsed(oid: string, dirs: readonly string[]): void {
  collapsed.set(oid, new Set(dirs));
  changed();
}

export const reviewing = (oid: string) => reviews.has(oid);
export const reviewed = (oid: string): ReadonlySet<string> => new Set(reviews.get(oid) ?? []);
export function toggleReview(oid: string): void {
  if (reviews.has(oid)) reviews.delete(oid);
  else {
    reviews.set(oid, []);
    while (reviews.size > MAX_REVIEWS) reviews.delete(reviews.keys().next().value!);
  }
  changed();
}
/** A file's diff was opened: during a review it counts as reviewed. */
export function markReviewed(oid: string, path: string): void {
  const done = reviews.get(oid);
  if (!done || done.includes(path) || done.length >= MAX_REVIEW_FILES) return;
  done.push(path);
  changed();
}
