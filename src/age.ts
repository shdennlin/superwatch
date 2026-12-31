/** Short relative ages for the wall (`now`, `5m`, `3h`, `2d`, `3w`, `4mo`, `2y`). */

const MINUTE = 60;
const HOUR = 3_600;
const DAY = 86_400;
const WEEK = 7 * DAY;
/** An average Gregorian month and year, so `11mo` never rounds up to a year. */
const MONTH = 2_629_746;
const YEAR = 31_556_952;

const UNITS = [['y', YEAR], ['mo', MONTH], ['w', WEEK], ['d', DAY], ['h', HOUR], ['m', MINUTE]] as const;

/** How long before `nowMs` the time `seconds` (since the epoch) was, in the largest whole
 * unit; under a minute, or in the future (clock skew), it is `now`. */
export function shortAge(seconds: number, nowMs: number): string {
  const age = Math.floor(nowMs / 1000) - seconds;
  for (const [unit, size] of UNITS) if (age >= size) return `${Math.floor(age / size)}${unit}`;
  return 'now';
}

/** Recency buckets for "what is changing now": the label is the upper bound, and the
 * level runs from 0 (freshest) to the last bucket (older than every bound). */
const RECENCY: readonly (readonly [label: string, seconds: number])[] = [
  ['<6h', 6 * HOUR], ['<1d', DAY], ['<5d', 5 * DAY], ['<14d', 14 * DAY],
];
export const RECENCY_LEVELS = RECENCY.length + 1;

export function recencyBucket(seconds: number, nowMs: number): { label: string; level: number } {
  const age = Math.floor(nowMs / 1000) - seconds;
  const level = RECENCY.findIndex(([, bound]) => age < bound);
  if (level === -1) return { label: '>14d', level: RECENCY.length };
  return { label: RECENCY[level][0], level };
}

/** Says how old the oldest fetch is once it is a day or more: upstream counts and remote
 * branches are no newer than that. `null` when nothing is that old or nothing ever fetched. */
export function staleFetchNote(repositories: readonly { relativePath: string; lastFetch?: number }[],
  nowMs: number): string | null {
  let oldest: { relativePath: string; lastFetch: number } | null = null;
  for (const { relativePath, lastFetch } of repositories) {
    if (lastFetch !== undefined && (oldest === null || lastFetch < oldest.lastFetch)) oldest = { relativePath, lastFetch };
  }
  if (oldest === null || Math.floor(nowMs / 1000) - oldest.lastFetch < DAY) return null;
  const where = oldest.relativePath === '.' ? 'superproject' : oldest.relativePath;
  return `Upstream counts are as of each repository’s last fetch; the oldest was ${shortAge(oldest.lastFetch, nowMs)} ago (${where}).`;
}
