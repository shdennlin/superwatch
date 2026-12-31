import { expect, test } from 'bun:test';
import { recencyBucket, shortAge, staleFetchNote } from '../src/age';

const now = 1_800_000_000_000;
const before = (seconds: number) => now / 1000 - seconds;

test('short ages pick the largest whole unit', () => {
  expect(shortAge(before(0), now)).toBe('now');
  expect(shortAge(before(59), now)).toBe('now');
  expect(shortAge(before(60), now)).toBe('1m');
  expect(shortAge(before(59 * 60), now)).toBe('59m');
  expect(shortAge(before(3 * 3600 + 59 * 60), now)).toBe('3h');
  expect(shortAge(before(2 * 86_400), now)).toBe('2d');
  expect(shortAge(before(13 * 86_400), now)).toBe('1w');
  expect(shortAge(before(29 * 86_400), now)).toBe('4w');
  expect(shortAge(before(31 * 86_400), now)).toBe('1mo');
  expect(shortAge(before(150 * 86_400), now)).toBe('4mo');
  expect(shortAge(before(364 * 86_400), now)).toBe('11mo');
  expect(shortAge(before(366 * 86_400), now)).toBe('1y');
  expect(shortAge(before(3 * 366 * 86_400), now)).toBe('3y');
});

test('a commit dated in the future (clock skew) reads as now', () => {
  expect(shortAge(before(-7200), now)).toBe('now');
});

test('recency buckets: <6h, <1d, <5d, <14d, >14d, with the freshest level at 0', () => {
  expect(recencyBucket(before(0), now)).toEqual({ label: '<6h', level: 0 });
  expect(recencyBucket(before(6 * 3600 - 1), now)).toEqual({ label: '<6h', level: 0 });
  expect(recencyBucket(before(6 * 3600), now)).toEqual({ label: '<1d', level: 1 });
  expect(recencyBucket(before(86_400 - 1), now)).toEqual({ label: '<1d', level: 1 });
  expect(recencyBucket(before(86_400), now)).toEqual({ label: '<5d', level: 2 });
  expect(recencyBucket(before(5 * 86_400), now)).toEqual({ label: '<14d', level: 3 });
  expect(recencyBucket(before(14 * 86_400), now)).toEqual({ label: '>14d', level: 4 });
  expect(recencyBucket(before(-3600), now)).toEqual({ label: '<6h', level: 0 });
});

test('a fetch older than a day is named, the oldest first; newer and never fetched say nothing', () => {
  const now = 10 * 86_400 * 1000;
  const at = (daysAgo: number) => 10 * 86_400 - daysAgo * 86_400;
  expect(staleFetchNote([{ relativePath: '.', lastFetch: at(0.5) }, { relativePath: 'a' }], now)).toBeNull();
  expect(staleFetchNote([{ relativePath: '.', lastFetch: at(2) }, { relativePath: 'core', lastFetch: at(5) }], now))
    .toBe('Upstream counts are as of each repository’s last fetch; the oldest was 5d ago (core).');
  expect(staleFetchNote([{ relativePath: '.', lastFetch: at(1) }], now))
    .toBe('Upstream counts are as of each repository’s last fetch; the oldest was 1d ago (superproject).');
});
