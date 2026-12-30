import assert from 'node:assert/strict';
import { test } from 'node:test';
import { HASH, matchesSearch, searchTerms } from '../webview/search';

test('a commit hash is found by its start only, so words do not match inside hashes', () => {
  const fields = ['fix the thing', 'Ada', `${HASH}1234add9f0`, '#91 pull request'];
  const found = (query: string) => matchesSearch(fields, searchTerms(query));
  assert.equal(found('1234'), true);
  assert.equal(found('1234add9f0'), true);
  assert.equal(found('add'), false);
  assert.equal(found('234a'), false);
  assert.equal(found('ada thing'), true);
  assert.equal(found('#91'), true, 'a pull request number is not a hash');
});
