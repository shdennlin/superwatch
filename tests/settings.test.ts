import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_POLICY, RepositorySettings, validateRef, type StateStore } from '../src/settings';

class MemoryStore implements StateStore {
  values = new Map<string, unknown>();
  get<T>(key: string): T | undefined { return this.values.get(key) as T | undefined; }
  async update(key: string, value: unknown): Promise<void> {
    if (value === undefined) this.values.delete(key); else this.values.set(key, structuredClone(value));
  }
}

test('the base defaults to origin/develop and is overridable per occurrence', async () => {
  const store = new MemoryStore();
  const settings = new RepositorySettings(store);
  assert.deepEqual(DEFAULT_POLICY, { base: 'origin/develop' });
  assert.deepEqual(settings.get('/root', 'services/api'), DEFAULT_POLICY);
  await settings.set('/root', 'services/api', { base: 'origin/main' });
  assert.deepEqual(settings.get('/root', 'services/api'), { base: 'origin/main' });
  await settings.set('/root', 'services/api', { base: 'origin/develop' });
  assert.equal(store.values.size, 0, 'back to the default leaves no record');
});

test('an expected branch stored by an older version is ignored and never sent to the engine', async () => {
  const store = new MemoryStore();
  store.values.set('superwatch.policies:/root', { a: { base: 'origin/x', expectedBranch: 'main' }, b: { expectedBranch: 'main' } });
  const settings = new RepositorySettings(store);
  assert.deepEqual(settings.policies('/root'), [{ relativePath: 'a', base: 'origin/x' }]);
  await settings.set('/root', 'a', { base: 'origin/y' });
  assert.deepEqual(store.values.get('superwatch.policies:/root'), { a: { base: 'origin/y' } });
});

test('root and submodule overrides, and same-basename paths, stay separate', async () => {
  const store = new MemoryStore();
  const settings = new RepositorySettings(store);
  await settings.set('/root', '.', { base: 'origin/trunk' });
  await settings.set('/root', 'services/api', { base: 'origin/release' });
  assert.deepEqual(settings.get('/root', 'tools/api'), DEFAULT_POLICY);
  assert.equal(settings.get('/root', '.').base, 'origin/trunk');
  assert.equal(settings.get('/other-root', 'services/api').base, 'origin/develop');
  assert.deepEqual(settings.policies('/root'), [
    { relativePath: '.', base: 'origin/trunk' },
    { relativePath: 'services/api', base: 'origin/release' },
  ]);
});

test('clearing an override restores the default', async () => {
  const store = new MemoryStore();
  const settings = new RepositorySettings(store);
  await settings.set('/root', 'a', { base: 'origin/x' });
  await settings.clear('/root', 'a');
  assert.deepEqual(settings.get('/root', 'a'), DEFAULT_POLICY);
  assert.deepEqual(settings.policies('/root'), []);
  assert.equal(store.values.size, 0, 'no empty records left behind');
});

test('ref and branch inputs are validated; invalid values are not stored', async () => {
  for (const good of ['origin/develop', 'develop', 'refs/remotes/upstream/main', 'release/2026.11']) {
    assert.equal(validateRef(good), undefined, good);
  }
  for (const bad of ['', '  ', 'has space', 'a..b', '-flag', 'end.lock', 'trailing/', 'ctl\u0001', 'a~b', 'a^b', 'a:b', '@']) {
    assert.ok(validateRef(bad), `${JSON.stringify(bad)} must be rejected`);
  }
  const store = new MemoryStore();
  const settings = new RepositorySettings(store);
  await assert.rejects(settings.set('/root', 'a', { base: 'bad ref' }), /base/);
  await assert.rejects(settings.set('/root', '../escape', { base: 'origin/x' }), /path/);
  assert.equal(store.values.size, 0);
});
