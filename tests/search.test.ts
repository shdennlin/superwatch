import { expect, test } from 'bun:test';
import { matchesSearch, searchTerms } from '../webview/search';

test('the query splits on spaces and ignores case; an empty query has no terms', () => {
  expect(searchTerms('  Feat  Login ')).toEqual(['feat', 'login']);
  expect(searchTerms('   ')).toEqual([]);
});

test('every term must appear somewhere in the row, in any order', () => {
  const row = ['apps/web', 'feat/login-page'];
  expect(matchesSearch(row, searchTerms('login web'))).toBe(true);
  expect(matchesSearch(row, searchTerms('LOGIN'))).toBe(true);
  expect(matchesSearch(row, searchTerms('login api'))).toBe(false);
});

test('a term cannot straddle two fields', () => {
  expect(matchesSearch(['apps/web', 'feat/login'], searchTerms('web feat'))).toBe(true);
  expect(matchesSearch(['apps/web', 'feat/login'], searchTerms('webfeat'))).toBe(false);
});

test('an empty query matches every row', () => {
  expect(matchesSearch(['anything'], [])).toBe(true);
});
