/** Read-only diff documents for a commit's changed files. A side is one path of one
 * commit (or nothing, for the missing side of an added or deleted file), encoded in a
 * `superwatch-git:` URI and served by a content provider from objects only. Free of
 * `vscode` imports so the encoding and text rules are unit-tested. */
import type { FileContent } from './backend/contracts';

export const DIFF_SCHEME = 'superwatch-git';

export type DiffSide = { repoId: string; checkoutId: string; oid: string | null; path: string };

const OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/** URI path and query for a side; the path keeps the file name for titles and languages. */
export function encodeSide(side: DiffSide): { path: string; query: string } {
  return {
    path: `/${side.path}`,
    query: JSON.stringify({ repo: side.repoId, checkout: side.checkoutId, oid: side.oid }),
  };
}

/** The side a URI names, or `null` when anything in it is malformed. */
export function decodeSide(path: string, query: string): DiffSide | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(query);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null) return null;
  const { repo, checkout, oid } = parsed as Record<string, unknown>;
  const file = path.startsWith('/') ? path.slice(1) : '';
  // A path in a tree (mirror of treePath): no escapes, but `\\` and `:` are legal
  // names; the side is only ever read from objects, never joined into a disk path.
  const validPath = file !== '' && !file.includes('\0')
    && file.split('/').every((part) => part !== '' && part !== '.' && part !== '..');
  if (typeof repo !== 'string' || !repo || typeof checkout !== 'string' || !checkout || !validPath) return null;
  if (oid !== null && (typeof oid !== 'string' || !OID.test(oid))) return null;
  return { repoId: repo, checkoutId: checkout, oid, path: file };
}

/** Document text for one side; binary and oversized files get a plain note. */
export function documentText(content: FileContent | null): string {
  if (content === null || content.entry === 'missing') return '';
  if (content.binary) return `Binary file not shown (${content.size} bytes).\n`;
  if (content.text === null) return `File too large to show (${content.size} bytes).\n`;
  if (content.truncated) return `${content.text}\n\n[Superwatch shows the first 4 MiB of ${content.size} bytes.]\n`;
  return content.text;
}

/** `name (abc1234 ↔ def5678)`; an absent side is shown as `(none)`. */
export function diffTitle(path: string, left: string | null, right: string | null): string {
  const name = path.slice(path.lastIndexOf('/') + 1);
  const short = (oid: string | null) => (oid ? oid.slice(0, 7) : '(none)');
  return `${name} (${short(left)} ↔ ${short(right)})`;
}
