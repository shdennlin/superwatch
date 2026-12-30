/** Merged pull requests named in commit subjects, and their pages on the hosted
 * repository. Shared by host and browser; the subject rules match the core's
 * `pulls::pull_request_number` so the graph links exactly what the Overview counts. */
import type { Snapshot, WebRemote } from './backend/contracts';

const MAX_DIGITS = 15;
const MERGE = /^Merge pull request #(\d+)(?= |$)/;
const SQUASH = / \(#(\d+)\)\s*$/;

function valid(digits: string): number | null {
  if (digits.length === 0 || digits.length > MAX_DIGITS) return null;
  const n = Number(digits);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

/** Where `#N` sits in a merge or squash subject, or `null` for other subjects. */
export function pullRequestToken(subject: string): { start: number; end: number; number: number } | null {
  if (subject.startsWith('Merge pull request #')) {
    // Like the core: a merge subject is judged as a merge subject only.
    const merge = MERGE.exec(subject);
    const n = merge ? valid(merge[1]) : null;
    if (!merge || n === null) return null;
    const start = 'Merge pull request '.length;
    return { start, end: start + 1 + merge[1].length, number: n };
  }
  const squash = SQUASH.exec(subject);
  if (squash) {
    const n = valid(squash[1]);
    const start = squash.index + 2; // after " ("
    return n === null ? null : { start, end: start + 1 + squash[1].length, number: n };
  }
  return null;
}

export function pullRequestNumber(subject: string): number | null {
  return pullRequestToken(subject)?.number ?? null;
}

/** The page of pull request `number`; GitHub and GitHub Enterprise share this shape. */
/** The browser URL of a hosted repository (its host, owner and name only). */
export function repositoryUrl(web: WebRemote): string {
  return `https://${web.host}/${encodeURIComponent(web.owner)}/${encodeURIComponent(web.name)}`;
}

/** The hosted repository of a checkout, from the snapshot alone; `null` when the checkout is
 * unknown or has no hosted remote. The remote is the one its base comes from (else origin). */
export function repositoryLink(snapshot: Snapshot | null, repoId: string, checkoutId: string): string | null {
  const web = snapshot?.repositories.find((r) => r.id === repoId)?.checkouts.find((c) => c.id === checkoutId)?.web;
  return web ? repositoryUrl(web) : null;
}

export function pullRequestUrl(web: WebRemote, number: number): string {
  return `https://${web.host}/${encodeURIComponent(web.owner)}/${encodeURIComponent(web.name)}/pull/${number}`;
}

/** The GitHub Pull Requests extension that VS Code can open a pull request in. */
export const PULL_REQUESTS_EXTENSION = 'GitHub.vscode-pull-request-github';

/** The `vscode://` link that opens a pull request page in that extension, or `null` when the
 * page is not on github.com (the extension's own handler only accepts github.com pages). */
export function pullRequestEditorLink(web: WebRemote, number: number, scheme: string): string | null {
  if (web.host.toLowerCase() !== 'github.com') return null;
  const page = pullRequestUrl(web, number);
  return `${scheme}://${PULL_REQUESTS_EXTENSION}/open-pull-request-webview?uri=${encodeURIComponent(page)}`;
}

/** `5m ago`, `3h ago`, `2d ago`, `4w ago`; future or zero ages read `just now`. */
export function ago(seconds: number, nowMs: number): string {
  const age = Math.floor(nowMs / 1000) - seconds;
  if (age < 60) return 'just now';
  for (const [unit, size] of [['w', 604_800], ['d', 86_400], ['h', 3_600], ['m', 60]] as const) {
    if (age >= size) return `${Math.floor(age / size)}${unit} ago`;
  }
  return 'just now';
}
