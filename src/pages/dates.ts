/** The Date column of a repository's commit table: which time each row shows. `author`
 * is the author time (what `git log` shows by default); `commit` is the committer time
 * (when the commit reached this history, so a rebase or merge makes it recent); `age` is
 * the committer time as a short age (`3h`) that moves on with the clock. */
export const DATE_MODES = ['author', 'commit', 'age'] as const;
export type DateMode = (typeof DATE_MODES)[number];

export function nextDateMode(mode: DateMode): DateMode {
  return DATE_MODES[(DATE_MODES.indexOf(mode) + 1) % DATE_MODES.length];
}

/** The commit time a row shows, in seconds since the epoch. */
export function commitDateSeconds(commit: { time: number; authorTime: number }, mode: DateMode): number {
  return mode === 'author' ? commit.authorTime : commit.time;
}
